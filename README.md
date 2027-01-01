<div align="center">

# 🔄 Jira ⟷ Freshworks Sync Hub

<img src="public/jira-freshservice.png" alt="Jira and Freshservice kept in sync in both directions" width="480">

**Self-hosted bidirectional synchronization engine.**

Enterprise-grade two-way sync between Atlassian Jira and Freshworks (Freshservice ITSM & Freshdesk Support) — a cost-effective, high-throughput private alternative to commercial cloud sync platforms without Forge limitations or per-user fees.

![Runtime](https://img.shields.io/badge/runtime-nodejs%2022.x-339933?logo=nodedotjs&logoColor=white)
![UI](https://img.shields.io/badge/UI-Alpine.js%20%2B%20Tailwind%20CSS-06B6D4?logo=alpinejs&logoColor=white)
![Storage](https://img.shields.io/badge/storage-SQLite%20%28better--sqlite3%29-003B57?logo=sqlite&logoColor=white)
![Egress](https://img.shields.io/badge/external%20egress-Jira%20%2B%20Freshworks-FF6900?logo=atlassian&logoColor=white)
[![Release](https://img.shields.io/github/v/release/otolochko/jira-freshservice-sync)](https://github.com/otolochko/jira-freshservice-sync/releases)
![License](https://img.shields.io/badge/license-MIT-green)

</div>

---

## ✨ Why

In modern IT operations, teams often rely on **Jira** for software development and project tracking alongside **Freshservice** or **Freshdesk** for IT service management and customer support. Without seamless integration, teams face:

- **Manual data duplication** — copying issues between systems, wasting time and introducing errors
- **Information silos** — critical updates in one system remain invisible in the other
- **Delayed response times** — support tickets created from Jira issues lack context and history
- **Compliance gaps** — audit trails are split across disconnected platforms

**Jira ⟷ Freshworks Sync Hub** solves these problems by providing:

| | |
|---|---|
| 🔄 **Bidirectional Sync** | Real-time two-way synchronization with conflict resolution strategies |
| 🛡️ **Anti-Loop Protection** | 4-layer defense (bot filtering, SHA-256 hashing, mutex locks, pairing signatures) prevents infinite sync loops |
| 🔗 **Comprehensive Mapping** | Field, status, priority, and user mappings with lifecycle control |
| 📥 **Link Existing Pairs** | Moving from another sync tool: link the pairs from a CSV file, checked row by row, with nothing written to Jira or Freshworks |
| 📎 **Full Record Sync** | Issues, comments, attachments, inline images, and subtasks stay in sync |
| 📊 **Enterprise Features** | Scheduled polling, bulk migration, multi-channel alerts, and REST API |
| 🏠 **Self-Hosted** | Complete data ownership, no per-user fees, no vendor lock-in |
| ⚡ **High Performance** | SQLite WAL mode, background queue workers, exponential backoff, per-site 429 handling and header-based request pacing |
| 🎨 **Dashboard UI** | Modern web interface for configuration, monitoring, and manual sync operations |

---

## 🧭 How it works

```mermaid
flowchart TB
    subgraph Polling["Polling Layer"]
        PS[PollingService]
        DB[(SQLite: polling_state)]
    end
    
    subgraph Queues["Queue Layer"]
        Q[QueueWorker]
        DB2[(SQLite: queue_jobs)]
    end
    
    subgraph Sync["Sync Layer"]
        SE[SyncEngine]
        DB3[(SQLite: sync_links\nconnections\nsettings\nsync_logs)]
    end
    
    subgraph Providers["External APIs"]
        J[Jira REST API v3]
        F[Freshworks API v2]
    end
    
    subgraph Alerts["Alerts"]
        S[Slack]
        D[Discord]
        T[Teams]
        O[Opsgenie]
        W[Webhooks]
    end
    
    PS -->|discover changes| J
    PS -->|discover changes| F
    PS -->|store checkpoints| DB
    
    PS -->|enqueue jobs| Q
    Q -->|persist jobs| DB2
    Q -->|process jobs| SE
    
    SE -->|CRUD operations| J
    SE -->|CRUD operations| F
    SE -->|store links/logs| DB3
    SE -->|send alerts| S
    SE -->|send alerts| D
    SE -->|send alerts| T
    SE -->|send alerts| W
```

**Data Flow:**
1. **Polling Service** periodically checks Jira and Freshworks for new or updated records using stored checkpoints
2. **Discovered changes** are enqueued as jobs in SQLite with durability guarantees
3. **Queue Worker** runs up to `QUEUE_CONCURRENCY` jobs at once (default 3), manual work first and rules taking turns, with automatic retries, exponential backoff, and per-site 429 rate limit handling
4. **Sync Engine** applies field mappings, resolves conflicts, prevents loops, and performs bidirectional synchronization
5. **Alert Service** sends notifications to Slack, Teams, Discord, Opsgenie, or webhooks on failures or important events

---

## 🏗️ Architecture

The whole application is **one Node.js process**: the same Fastify server serves the dashboard, exposes the management API and runs the background workers. There is no separate frontend server, no message broker and no external database.

```mermaid
flowchart LR
    subgraph Browser["Frontend (browser)"]
        UI["Dashboard SPA<br/>public/index.html + src/web<br/>Alpine.js + Tailwind CSS"]
    end

    subgraph Process["Backend (single Node.js 22 process)"]
        direction TB
        STATIC["@fastify/static<br/>serves public/"]
        API["Fastify /api routes<br/>Bearer auth · Zod validation"]
        subgraph Workers["Background workers (timers)"]
            POLL[PollingService]
            QW[QueueWorker]
            MIG[MigrationEngine]
            RET[Retention purge]
        end
        ENGINE["SyncEngine<br/>jiraToFresh / freshToJira handlers"]
        CLIENTS["JiraClient · FreshClient<br/>AlertService (Axios)"]
    end

    SQL[("SQLite (WAL)<br/>data/sync.db")]
    EXT["Jira Cloud / DC<br/>Freshservice / Freshdesk<br/>Slack · Teams · Discord · Opsgenie · Webhooks"]

    UI -- "GET /, /tailwind.css, /vendor/*" --> STATIC
    UI -- "fetch /api/* + Authorization: Bearer" --> API
    API --> SQL
    API -- "manual sync, migration, verify" --> ENGINE
    API --> MIG
    POLL -- "enqueue jobs" --> SQL
    QW -- "claim jobs" --> SQL
    QW --> ENGINE
    MIG --> ENGINE
    RET --> SQL
    ENGINE --> SQL
    ENGINE --> CLIENTS
    POLL --> CLIENTS
    CLIENTS -- "HTTPS (outbound only)" --> EXT
```

| Layer | Technology | Where | Responsibility |
|---|---|---|---|
| **Frontend** | Alpine.js, Tailwind CSS, Geist fonts, Lucide icons, Font Awesome Brands (vendored, no CDN) | `public/index.html`, `src/web/`, `public/vendor/` | Single-page dashboard: KPIs and activity charts, the Inbox of failed and blocked work, setup wizard, integration rules and mappings, sync links with per-pair details, queue, logs, alerts, a command palette (`Ctrl+K` / `⌘K`), error hints, a Local/UTC date switch and an Auto-refresh switch. Tailwind is compiled to `public/tailwind.css` by `npm run build:css`; the typed browser code in `src/web/` is bundled by esbuild into `public/assets/` by `npm run build:web` |
| **HTTP server** | Fastify v5, `@fastify/static`, Pino | `src/server.ts` | Serves the static dashboard (unknown non-API paths fall back to `index.html`), registers the API under `/api`, starts the workers, purges old data, drains everything on `SIGTERM` |
| **Management API** | Fastify routes, Zod | `src/routes/api.ts`, `src/routes/api/` | Connections, settings, backups, observability, integrations, links, queue, migration, logs, alerts. Session-cookie or Bearer-token check with failed-auth throttling; `GET /api/health`, `POST /api/login`, and `POST /api/logout` are exempt from prior auth |
| **Background workers** | `setTimeout` loops inside the process | `src/services/polling/`, `src/services/queue/`, `src/services/migration/` | `PollingService` discovers changes and enqueues jobs; `QueueWorker` claims and executes them in `QUEUE_CONCURRENCY` slots (priority tiers, fair across rules) with retries/backoff/per-site 429 parking; `MigrationEngine` runs bulk backfills |
| **Sync core** | TypeScript modules | `src/services/sync/` | Field/status/priority/user mapping, conflict policy, anti-loop checks, comments, attachments, inline images, subtasks |
| **Provider clients** | Axios, `form-data` | `src/services/jira/`, `src/services/freshservice/`, `src/services/notifications/` | Jira REST v3, Freshworks REST v2, alert webhooks; SSRF-safe attachment downloads in `src/services/http/` |
| **Storage** | SQLite via `better-sqlite3` (synchronous, WAL) | `src/db/` | Connections and settings (optionally AES-256-GCM encrypted), rules, links, queue, checkpoints, logs |

**How the frontend talks to the backend:**
- The browser loads `index.html` and static assets from the same origin — no CORS, no separate deployment.
- Every dashboard action is a same-origin `fetch` to `/api/*`. Unauthenticated browser requests to `/` or `/index.html` redirect (`302`) to `/login`, where `POST /api/login` validates `MANAGEMENT_API_TOKEN` and sets an `HttpOnly`, `SameSite=Strict` session cookie (`sync_hub_session`, `Secure` over HTTPS) backed by a SHA-256 hash in SQLite with a fixed TTL (`SESSION_TTL_HOURS`, default 24 hours). On a `401` response the dashboard redirects to `/login?expired=1`, and signing out calls `POST /api/logout` to revoke the session. UI preferences such as theme and the active tab live in `localStorage`.
- The frontend never calls Jira or Freshworks directly: provider credentials stay on the server, and all external traffic is outbound from the backend.

**How automatic sync runs without the UI:** the workers start together with the server, so sync keeps running whether or not the dashboard is open. The UI only configures rules and shows state that the workers write to SQLite.

---

## 🗄️ Stored data

All synchronization state, configuration, and history are stored in a **SQLite database** with WAL mode enabled for concurrent read/write performance.

**Database Location:**
- Default: `./data/sync.db` (relative to application root)
- Configurable via `DB_PATH` environment variable
- Docker: Persisted via volume mount at `/app/data`
- Debug traces are kept in a separate file next to it (`./data/sync.traces.db`), which is not part of backups

**Database Schema (13 Tables):**

<details>
<summary><b>Core Tables</b></summary>

| Table | Purpose |
|---|---|
| `settings` | Application configuration (notifications, retention, maintenance pause) |
| `maintenance_windows` | Planned maintenance windows |
| `connections` | Named Jira and Freshworks connections (credentials, optionally encrypted); each integration picks one of each |
| `integrations` | Integration definitions with field mappings and trigger filters |
| `sync_links` | Record pairing metadata (Jira issue ↔ Freshworks ticket/incident) |
| `creation_intents` | Operator resolution for uncertain remote creations |
| `side_effect_intents` | Durable reservations for non-idempotent comment, attachment and child-task creations |
| `synced_tasks` | History of synchronized issues/tickets |
| `synced_comments` | History of synchronized comments/notes |
| `synced_attachments` | History of synchronized file attachments |
| `sync_logs` | Detailed audit trail of all sync operations |
</details>

<details>
<summary><b>Queue & Migration Tables</b></summary>

| Table | Purpose |
|---|---|
| `queue_jobs` | Background job queue with retry state and timestamps |
| `migration_tasks`, `migration_items` | Bulk historical backfill progress and per-record outcomes |
| `polling_state` | Durable checkpoints for incremental discovery |
</details>

> [!WARNING]
> The SQLite database file contains sensitive information including API credentials (stored in `connections`, encrypted when `SETTINGS_ENCRYPTION_KEY` is set). Ensure proper filesystem permissions and backup procedures.

> [!NOTE]
> WAL mode requires SQLite 3.7.0+. The database directory must have write permissions for the Node.js process user.

---

## 🔐 Security & Access Control

| Feature | Mechanism |
|---|---|
| **Management API** | Bearer token authentication via `MANAGEMENT_API_TOKEN` (required) |
| **Local Development** | `ALLOW_INSECURE_LOCAL=true` allows loopback without token (development only) |
| **Alert Credentials** | Stored encrypted in SQLite settings table |
| **Jira/Freshworks API Keys** | Never stored in environment variables; configured as named connections via dashboard/API, encrypted at rest with `SETTINGS_ENCRYPTION_KEY`, never returned by the API |
| **HTTPS** | Required for production; use reverse proxy (nginx, Apache, Caddy) |
| **Rate Limiting** | 429 pauses only the affected site, honoring `Retry-After` (capped at 15 min); requests are paced from provider rate-limit headers before a 429 |

---

## ⚙️ Configuration

### Environment Variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `MANAGEMENT_API_TOKEN` | ✅ Yes | - | Secret token for dashboard login and REST API authentication (unless `ALLOW_INSECURE_LOCAL=true` on loopback) |
| `SESSION_TTL_HOURS` | No | `24` | Dashboard `HttpOnly` session cookie lifetime in hours (`1`–`168`) |
| `QUEUE_CONCURRENCY` | No | `3` | Queue jobs run at once (`1`–`10`). The jobs share each provider site's rate limit and each attachment transfer buffers up to 25 MB, so lower it for low rate-limit plans or small containers |
| `SETTINGS_ENCRYPTION_KEY` | No (recommended) | - | Encrypts `connections.config` and `notification_config` at rest using AES-256-GCM |
| `SETTINGS_ENCRYPTION_KEY_PREVIOUS` | No | - | Key rotation only: the old key, while `SETTINGS_ENCRYPTION_KEY` holds the new one; stored credentials are re-encrypted at the next start, then remove it |
| `PORT` | No | `3000` | HTTP server port |
| `HOST` | No | `0.0.0.0` | HTTP server bind address |
| `BIND_ADDRESS` | No | `127.0.0.1` | Docker Compose only: host interface the container port is published on |
| `DB_PATH` | No | `./data/sync.db` | Path to SQLite database |
| `LOG_LEVEL` | No | `info` | Pino log level (`trace`, `debug`, `info`, `warn`, `error`, `fatal`) |
| `NODE_ENV` | No | `production` | Runtime environment (`production` disables `pino-pretty`) |
| `ALLOW_INSECURE_LOCAL` | No | `false` | Allow loopback access without token (`HOST=127.0.0.1` / `localhost`, dev only) |
| `ALLOW_CUSTOM_PROVIDER_HOSTS` | No | `false` | Allow self-hosted/non-cloud provider and webhook hosts (e.g., Jira Data Center) |
| `TRUST_PROXY` | No | - | Reverse proxy IP/CIDR list or `true` so failed-auth throttling sees client IPs from `X-Forwarded-For` |
| `RETENTION_COMPLETED_JOBS_HOURS` | No | `24` | Completed queue job retention in hours |
| `RETENTION_FAILED_JOBS_DAYS` | No | `30` | Failed queue job retention in days |
| `RETENTION_LOGS_DAYS` | No | `30` | Sync log retention in days; a value saved in the dashboard overrides it |
| `TRACE_RETENTION_HOURS` | No | `24` | Debug trace retention in hours (1-168); a value saved in the dashboard overrides it |
| `TRACE_FAILED_RETENTION_DAYS` | No | `7` | Retention of the debug traces of failed executions in days (1-30) |
| `TRACE_MAX_MB` | No | `1024` | Size cap of the debug trace file in MB (100-102400) |
| `RCLONE_REMOTE` | No | - | Docker Compose `backup-offsite` profile only: rclone remote destination (e.g., `gdrive:sync-hub-backups`) |
| `RCLONE_INTERVAL` | No | `3600` | Docker Compose `backup-offsite` profile only: seconds between off-site copy runs |
| `RCLONE_KEEP_DAYS` | No | `30` | Docker Compose `backup-offsite` profile only: delete remote backup copies older than this many days |

### Application Settings (via Dashboard/API)

Configure through the web dashboard or REST API:

- **Jira Connections**: Named sites (Base URL, email, API token), including Atlassian service accounts / scoped API tokens routed via the Atlassian API gateway (`apiGateway` / `cloudId`); add as many as needed
- **Freshworks Connections**: Named accounts (Domain, API key, product type Freshservice/Freshdesk)
- **Sync Rules**: Each rule picks one Jira and one Freshworks connection (records are identified by connection plus key, so equal keys on different connections never collide). Direction (Jira→Fresh, Fresh→Jira, bidirectional), field mappings, trigger filters. Rules can be organized into folders and rule tags (organization of the page only; the sync never reads them). The page lists the rules or draws them as a topology map of Jira projects, Freshworks targets and connections
- **Status/Priority/User Mappings**: Custom mapping tables for workflow alignment
- **Subtask Sync**: Enable/disable subtask synchronization
- **Inline Images**: Extract and transfer inline images between platforms
- **Notifications**: Slack, Teams, Discord, Opsgenie / Jira Service Management Operations, or webhook endpoints with deduplication (2-min window, 10/10min cap per destination)
- **Maintenance Pause**: Hold polling, the queue worker and historical migrations without disabling any rule (Settings tab or `POST /api/settings/maintenance`); nothing is lost and no retry attempts are used
- **Maintenance Windows**: Plan the same hold ahead for every rule or one connection, with an automatic end or a manual resume (Settings tab or `/api/settings/maintenance/windows`)
- **Debug Traces**: A line-by-line trace of every queue job execution, migration item and polling cycle (Activity logs → Debug traces), downloadable as text, kept in a separate file for 24 hours by default (7 days for failed executions); credentials and file contents are never recorded

---

## 🛠️ Development

### Prerequisites

- **Node.js**: 22.x LTS (exact version: 22.24.0)
- **npm**: 10.x or later
- **Git**: For version control
- **Docker**: For containerized development (optional)
- **SQLite**: better-sqlite3 native compilation requires Python 3, make, g++

### Setup

```bash
# Clone the repository
git clone https://github.com/otolochko/jira-freshservice-sync.git
cd jira-freshservice-sync

# Install dependencies
npm install

# Configure environment
cp .env.example .env
# Edit .env and set MANAGEMENT_API_TOKEN

# Build Tailwind CSS, browser code and TypeScript
npm run build

# Start development server with hot reload
npm run dev
```

### Commands

| Command | Description |
|---|---|
| `npm run dev` | Start dev server with hot reload (tsx watch) |
| `npm run build` | Build CSS + browser code + compile TypeScript to ./dist |
| `npm run build:css` | Build Tailwind CSS once |
| `npm run dev:css` | Watch and rebuild Tailwind CSS on changes |
| `npm run build:web` | Type-check `src/web` and bundle it into `public/assets` |
| `npm run dev:web` | Rebuild `public/assets` on changes in `src/web` |
| `npm start` | Run production server |
| `npm test` | Build, then run all node:test suites in `src/tests/` (including the external import, advanced features and resilience verification suites) |
| `npm run test:live` | Run tests against configured live Jira/Freshworks instances |

### Project Layout

<details>
<summary><b>Source Structure</b></summary>

```text
src/
├── server.ts                          # Fastify bootstrap, plugins, graceful shutdown
├── types/index.ts                     # Global TypeScript types & interfaces
├── db/
│   ├── database.ts                    # SQLite abstraction, schema, migrations, retention
│   ├── logRun.ts                      # Execution context that groups sync log entries by run
│   ├── retention.ts                   # Effective log retention calculation
│   ├── maintenance.ts                 # Maintenance pause and the gate for the pause and windows
│   └── settingsCrypto.ts              # AES-256-GCM encryption at rest for credentials
├── routes/
│   ├── api.ts                         # Management REST API (hooks and routes under /api)
│   └── api/                           # Its connection, queue and link routes, body schemas, rule defaults and query filters
├── services/
│   ├── sync/
│   │   ├── syncEngine.ts              # SyncEngine facade: clients, locks, dispatch
│   │   ├── jiraToFresh.ts             # Jira → Freshworks event handler
│   │   ├── freshToJira.ts             # Freshworks → Jira event handler
│   │   ├── handlerContext.ts          # Engine capabilities for the handlers
│   │   ├── handlerSteps.ts            # Steps shared by both handlers
│   │   ├── inlineImageService.ts      # Inline image extraction & transfer
│   │   ├── inlineMediaEmbedding.ts    # Jira ADF media embedding & resolution
│   │   ├── descriptionImageSync.ts    # Jira description image transfer & embedding; Jira → Freshworks description comparison
│   │   ├── creationIntentService.ts   # Operator resolution and rejection of uncertain creations
│   │   ├── creationRecovery.ts        # Persist-before-POST with marker recovery
│   │   ├── manualLinkService.ts       # Manual link of an existing pair, unlink
│   │   ├── bulkLink.ts                # Check and link of many existing pairs from a CSV
│   │   ├── sideEffectRecovery.ts      # Durable reservations for comment/attachment/task writes
│   │   ├── fieldMapping.ts            # Standard vs custom field classification
│   │   ├── fieldMappers.ts            # Field extraction, value mappings, custom-field mappers
│   │   ├── triggerFilters.ts          # Trigger filter resolution and evaluation
│   │   ├── statusPriorityMapping.ts   # Status and priority resolution
│   │   ├── userMapping.ts             # Jira user ⟷ Freshworks agent resolution
│   │   ├── linkSnapshots.ts           # Checksums, mapping signatures, link snapshots, link state
│   │   ├── commentSync.ts             # Comment and note delivery
│   │   ├── attachmentSync.ts          # Attachment transfer, inline-image registry
│   │   ├── subtaskSync.ts             # Sub-task ⟷ child-task mirroring
│   │   ├── sideEffectHelpers.ts       # Shared delivery helpers
│   │   ├── jiraTransitions.ts         # Jira workflow transitions
│   │   ├── freshRouting.ts            # New-record routing for Freshworks
│   │   ├── freshResolveFields.ts      # Rule-defined fields for resolve/close updates
│   │   └── scheduleHelper.ts          # Operating schedule in the rule's time zone (days, holidays, hours)
│   ├── jira/
│   │   ├── jiraClient.ts              # Jira REST API v3 client
│   │   └── adfHelper.ts               # ADF ↔ HTML/text bidirectional converter
│   ├── freshservice/
│   │   ├── freshClient.ts             # Freshworks REST API v2 client
│   │   └── freshPayload.ts            # Normalizes option IDs to JSON numbers
│   ├── maintenance/
│   │   └── maintenanceWindowService.ts # Checks and stores planned maintenance windows
│   ├── http/
│   │   ├── attachmentDownloader.ts    # SSRF-safe attachment downloads
│   │   ├── logSafety.ts               # Safe error serialization and redaction
│   │   └── securityHeaders.ts         # HTTP security headers & CSP
│   ├── polling/
│   │   └── pollingService.ts          # Scheduled incremental discovery
│   ├── queue/
│   │   ├── queueWorker.ts             # Background SQLite queue: concurrent slots, fair claims, retries
│   │   ├── errorClassifier.ts         # HTTP/network error classification
│   │   └── rateLimitPause.ts          # Per-site 429 pauses and header-based request pacing
│   ├── migration/
│   │   ├── migrationEngine.ts         # Bulk historical backfill engine
│   │   ├── externalConfigImporter.ts  # External config → native rules importer
│   │   └── integrationTransfer.ts     # Native integration JSON export & import
│   └── notifications/
│       └── alertService.ts            # Multi-channel alerts (Slack, Teams, Discord, Opsgenie, Webhooks)
├── fixtures/
│   └── external_config_demo.json      # Sample external configuration
├── tests/                             # Node.js test-runner regression suites
└── web/                               # Browser code (typed), bundled to public/assets by npm run build:web

public/
├── index.html                         # Dashboard SPA (Alpine.js, Tailwind CSS)
├── login.html                         # Login page
└── assets/                            # Generated browser bundles (git-ignored)

scripts/
├── build-web.mjs                      # esbuild bundling of src/web into public/assets
├── bench.mjs                          # Performance benchmark runner (bench-seed.mjs: data, bench-cases.mjs: cases)
├── test-live.mjs                      # Live-instance test runner
├── live-connections.mjs               # Connection selection for live tests
├── live-comment-checks.mjs            # Live comment scenario helpers
├── live-field-checks.mjs              # Live field mapping scenario helpers
├── live-media-checks.mjs              # Live media/inline-image scenario helpers
└── live-test-profile.mjs              # Sandbox profile helpers

tsconfig.build.json                    # Production TypeScript build config (excludes web/tests/fixtures)

docs/                                  # Comprehensive documentation
├── architecture.md
├── api-reference.md
├── sync-engine.md
├── database.md
├── configuration.md
├── external-integrations.md
├── deployment.md
├── migration.md
├── performance.md
├── polling.md
├── project-pitfalls.md
├── release.md
├── tools-and-scripts.md
├── live-testing.md
├── local-testing-ngrok.md
├── setup-guide-ua.md
├── ui-design.md
├── testing.md
└── testing-playbook.md
```

</details>

### Architecture Overview

See [docs/architecture.md](docs/architecture.md) for detailed architecture diagrams and module descriptions including:
- Anti-loop mechanisms (4 layers)
- Conflict resolution strategies (`LAST_WINS`, `JIRA_WINS`, `FRESH_WINS`)
- Full data flow diagrams
- Technology stack details

---

## 🚀 Deployment

### Prebuilt Image from GHCR (Recommended for Production)

Every stable [GitHub Release](https://github.com/otolochko/jira-freshservice-sync/releases) publishes a multi-arch (`linux/amd64`, `linux/arm64`) Docker image to GitHub Container Registry (`ghcr.io/otolochko/jira-freshservice-sync`) tagged with `X.Y.Z`, `X.Y`, `X`, and `latest`. Pin an exact version (e.g. `:1.0.0`) or major line (`:1`) in production, and see [CHANGELOG.md](CHANGELOG.md) for release notes.

```bash
docker run -d \
  --name jira-freshservice-sync \
  --restart unless-stopped \
  -p 127.0.0.1:3000:3000 \
  -v "$(pwd)/data:/app/data" \
  -e MANAGEMENT_API_TOKEN=your_strong_random_string \
  -e LOG_LEVEL=info \
  ghcr.io/otolochko/jira-freshservice-sync:1
```

### Docker Compose (Build from Source)

```bash
# Clone and configure (check out a release tag such as v1.0.0 for stable deployments)
git clone https://github.com/otolochko/jira-freshservice-sync.git
cd jira-freshservice-sync

# Create .env file with your token
cp .env.example .env
# Set MANAGEMENT_API_TOKEN=your_strong_random_string

# Start the container
docker compose up -d

# View logs
docker compose logs -f

# Stop the service
docker compose down
```

**Docker Compose Features:**
- Automatic restart on crash (`restart: unless-stopped`)
- Graceful shutdown (5-minute stop grace period)
- Health check endpoint (`/api/health`)
- Persistent storage via `./data:/app/data` volume mount
- Loopback binding by default (set `BIND_ADDRESS=0.0.0.0` for remote access behind firewall)

> [!IMPORTANT]
> For remote access, **always** put a TLS-terminating reverse proxy (nginx, Apache, Caddy) in front. The management API uses plain HTTP.

### Production Docker (Local Build)

```bash
# Build the image
docker build -t jira-freshservice-sync:latest .

# Run with custom configuration
docker run -d \
  --name jira-freshservice-sync \
  --restart unless-stopped \
  -p 127.0.0.1:3000:3000 \
  -v /path/to/data:/app/data \
  -e MANAGEMENT_API_TOKEN=your_token \
  -e LOG_LEVEL=info \
  jira-freshservice-sync:latest
```

### Bare Metal / Systemd

```bash
# Install Node.js 22.x and dependencies
# (see https://github.com/nodesource/distributions)

# Install and build
npm install
npm run build

# Create systemd service
cat > /etc/systemd/system/jira-freshservice-sync.service << 'EOF'
[Unit]
Description=Jira Freshservice Sync Hub
After=network.target

[Service]
Type=simple
User=node
WorkingDirectory=/opt/jira-freshservice-sync
Environment=NODE_ENV=production
Environment=PORT=3000
Environment=HOST=0.0.0.0
Environment=DB_PATH=/var/lib/jira-freshservice-sync/sync.db
Environment=MANAGEMENT_API_TOKEN=your_token
ExecStart=/usr/bin/node dist/server.js
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

# Enable and start
sudo systemctl daemon-reload
sudo systemctl enable jira-freshservice-sync
sudo systemctl start jira-freshservice-sync
```

---

## 📡 REST API

The service provides a comprehensive REST API for configuration, monitoring, and manual sync operations.

**Base URL:** `http://localhost:3000/api` (or your configured host/port)

**Authentication:** Dashboard `HttpOnly` session cookie (`sync_hub_session` via `POST /api/login`) or Bearer token via `Authorization: Bearer <MANAGEMENT_API_TOKEN>` header

**Public Endpoints:** `GET /api/health`, `POST /api/login`, `POST /api/logout` — no prior authentication required

| Category | Endpoints | Description |
|---|---|---|
| **Auth** | `POST /api/login`, `POST /api/logout`, `GET /api/session` | Dashboard session login, logout, and active auth mode |
| **Health & Observability** | `GET /api/health`, `GET /api/health/details`, `GET /api/inbox`, `GET /api/inbox/job-groups/:groupId`, `GET /api/metrics` | Public health check, detailed operational diagnostics, the Inbox of failed and blocked work (with its failed jobs grouped by cause and one group's jobs), and Prometheus text metrics |
| **Connections** | `GET/POST /api/connections`, `PUT/DELETE /api/connections/:id`, `GET /api/connections/:id/dependencies`, `POST /api/connections/:id/test` | Named Jira/Freshworks connections |
| **Settings & Backups** | `GET/POST /api/settings/notifications`, `GET/POST /api/settings/retention`, `GET/POST /api/settings/maintenance`, `GET/POST /api/settings/maintenance/windows`, `POST /api/settings/maintenance/windows/preview`, `PUT /api/settings/maintenance/windows/:id`, `POST /api/settings/maintenance/windows/:id/end`, `GET/POST /api/settings/backup`, `POST /api/backups`, `GET /api/backups/:name/download` | Notification compatibility settings, log retention, the maintenance pause and windows, and SQLite backups |
| **Integrations** | `GET/POST /api/integrations`, `GET/DELETE /api/integrations/:id`, `GET /api/integrations/export`, `GET /api/integrations/:id/export`, `POST /api/integrations/import`, `POST /api/integrations/apply`, `POST /api/integrations/apply/dry-run`, `POST /api/integrations/import/external`, `PUT /api/integrations/:id/organization`, `POST /api/rule-folders`, `PUT/DELETE /api/rule-folders/:id` | Integration rule upsert, folders and tags of the Sync rules page, deletion, export, import, and declarative apply by slug (config as code; the `sync-hub` CLI wraps it, see [Tools & Scripts](docs/tools-and-scripts.md#5-sync-hub-cli)) |
| **Sync Links** | `GET /api/links`, `GET /api/links/:id/details`, `GET/POST /api/integrations/:id/links`, `POST /api/integrations/:id/links/bulk/check`, `POST /api/integrations/:id/links/bulk`, `DELETE /api/integrations/:id/links/:linkId`, `POST /api/integrations/:id/links/:linkId/unlink`, `GET /api/integrations/:id/ignored-records`, `DELETE /api/integrations/:id/ignored-records/:recordId` | List and inspect pairs (last synced state and recent syncs), link existing records (one, or many from a CSV file), unlink or retire record pairings; ignored records |
| **Creation Intents** | `GET /api/integrations/:id/creation-intents`, `POST /api/integrations/:id/creation-intents/resolve`, `POST /api/integrations/:id/creation-intents/reject` | Resolve uncertain creations, or reject one so the next sync creates the record again |
| **Manual Sync** | `POST /api/sync/manual`, `POST /api/integrations/:id/resync` | Trigger immediate sync or queue link resync |
| **Queue** | `GET /api/queue`, `GET /api/queue/jobs/:id`, `POST /api/queue/retry-all`, `POST /api/queue/:id/retry` | Inspect and retry failed jobs |
| **Migration** | `POST /api/migration/dry-run`, `POST /api/migration/start`, `GET /api/migration/tasks`, `GET /api/migration/tasks/:id/items`, `GET /api/migration/tasks/:id/export`, `POST /api/migration/pause/:id`, `POST /api/migration/resume/:id`, `POST /api/migration/retry-failed/:id`, `POST /api/migration/cancel/:id` | Bulk historical backfill |
| **Polling** | `GET /api/polling/status`, `POST /api/integrations/:id/poll` | Discovery checkpoints and errors; Poll Now for one rule |
| **Notifications** | `GET/POST /api/notifications`, `GET/PUT/DELETE /api/notifications/:id`, `POST /api/notifications/:id/test`, `POST /api/notifications/discard` | Failure alert destination management; discard of saved destinations that cannot be read |
| **Audit** | `GET /api/logs`, `GET /api/logs/runs` | View sync operation history and grouped runs |

**Full API Reference:** See [docs/api-reference.md](docs/api-reference.md) for complete endpoint specifications with request/response schemas and cURL examples.

---

## 🔄 Sync Configuration

### Integration Rules

Each integration defines:
- **Direction**: Jira → Freshworks, Freshworks → Jira, or bidirectional
- **Jira Project Key**: Source project in Jira
- **Freshworks Type**: Target entity type (Freshservice: incident, request, change, problem, task; Freshdesk: ticket)
- **Field Mappings**: Custom field-to-field mappings with value transformations
- **Trigger Filters**: Conditions for when to trigger sync (JQL, field changes, etc.), combinable with AND/OR groups
- **Status Mappings**: Map Jira statuses to Freshworks statuses
- **Priority Mappings**: Map Jira priorities to Freshworks priorities
- **User Mappings**: Map Jira users to Freshworks contacts/agents
- **Feature Flags**: Enable/disable subtasks, comments, attachments, inline images

### Conflict Resolution

Three strategies available:

| Strategy | Behavior |
|---|---|
| `LAST_WINS` | Most recent change wins (default) |
| `JIRA_WINS` | Jira is always the source of truth |
| `FRESH_WINS` | Freshworks is always the source of truth |

### Anti-Loop Defense

Four layers of protection prevent infinite sync loops:

1. **Bot Account Filtering** — Skips changes authored by the sync service account
2. **SHA-256 State Hashing** — Compares payload checksums to detect no-op updates
3. **In-Memory Mutex Locks** — Prevents concurrent sync of linked records
4. **Pairing Comment Signatures** — Detects `[###jira-sync-hub:...]` markers to avoid comment ping-pong

---

## 📦 Bulk Migration

For historical data backfill, use the migration engine:

```bash
# Preview matched items without modifying state
POST /api/migration/dry-run
{
  "integrationId": "your-integration-id",
  "direction": "JIRA_TO_FRESH",
  "query": "project = \"ITSM\" AND status != \"Closed\""
}

# Start a migration via API
POST /api/migration/start
{
  "integrationId": "your-integration-id",
  "direction": "JIRA_TO_FRESH"
}

# Check migration tasks and progress
GET /api/migration/tasks
```

**Migration Features:**
- Dry-run mode for preview
- Lists every matching record first, then syncs them one by one
- Per-record outcomes, progress and CSV export
- Pause, resume (also after a restart), retry of failed records and cancellation
- External configuration import

**Note:** A restart leaves a running migration paused; resume it from the dashboard or `POST /api/migration/resume/:id`.

---

## 📊 Scheduled Polling

The service automatically polls for changes at configurable intervals.

| Setting | Default | Range |
|---|---|---|
| `pollingIntervalSeconds` | 120 | 30–86400 seconds |
| **Initial Catch-up** | ~5 minutes of history on activation |
| **Linked Record Sweep** | Active pairs every 15 minutes (or each cycle with `resyncChecks`), closed pairs every 24 hours; configurable per integration (`linkedSweep`) |

**Polling API:**
```bash
# Check polling status
GET /api/polling/status

# Resync linked records
POST /api/integrations/:id/resync

# Poll one rule now (respects operating hours, rate limits, the maintenance pause and windows)
POST /api/integrations/:id/poll
```

> [!NOTE]
> Older unlinked records require Bulk Migration. Checkpoint advancement means durable enqueue, not completed remote delivery.

---

## 🚨 Alerts & Notifications

On the dashboard’s **Notifications** page, add named failure notification destinations and view, edit, delete, or test each saved record. Matching failures are delivered independently to all enabled destinations. Provider credentials are on **Connections**; polling status is on **Settings**.

**Supported Channels:**
- **Slack**: Webhook URLs with Block Kit formatting
- **Microsoft Teams (Workflows)**: Workflow webhook URLs (the "Send webhook alerts to a channel" template) with Adaptive Card formatting
- **Microsoft Teams (Office 365 Connector, deprecated)**: Webhook URLs with MessageCard formatting; Microsoft is retiring Connectors, so use Workflows for new destinations
- **Discord**: Incoming webhook URLs with rich embeds
- **Opsgenie / Jira Service Management Operations**: Alerts API v2 with an API key and a region (US, EU or JSM); repeats of one failure update one open alert
- **Generic Webhooks**: Any HTTPS endpoint with JSON payload

**Alert Features:**
- Deduplication: 2-minute window per entity and destination
- Rate limiting: Maximum 10 alerts per destination per 10 minutes (with suppressed count note)
- Configuration: `notifyOnFailure` and `notifyOnPermanentFailOnly` options
- Routing: each destination receives the failures of every sync rule or only of the selected ones, with or without system alerts (server crash, failed database backup)
- Signing: generic webhook requests can be signed with HMAC-SHA256 (`X-SyncHub-Signature`)
- Non-blocking: Alerts are sent asynchronously without blocking sync operations

**Example Slack Alert:**
```json
{
  "channel": "#jira-sync-alerts",
  "webhookUrl": "https://hooks.slack.com/services/...",
  "notifyOnFailure": true,
  "notifyOnPermanentFailOnly": false
}
```

---

## 🛡️ Error Handling

The system implements robust error handling with automatic recovery:

| Error Type | Behavior |
|---|---|
| **Gateway Outage** | 12 attempts with exponential backoff (capped at 300s) |
| **Network/Auth (401/403)** | 12 attempts; first rejection triggers one alert |
| **Rate Limit (429)** | Parks the jobs of the affected site until `Retry-After` (capped at 15 min); other connections continue; no attempt consumed |
| **Transient Errors** | Retries up to job's `maxAttempts` |
| **Permanent Errors (400/404/405/413/422)** | Fails immediately, no retries |

**Manual Recovery:**
```bash
# Retry all failed jobs
POST /api/queue/retry-all

# Retry specific job
POST /api/queue/:id/retry
```

---

## ⚠️ Known Limitations

- **Jira REST API**: Uses v3; legacy search fallback is not a general Data Center REST v2 adapter
- **Polling Only**: No inbound webhooks; sync is outbound polling-based
- **Single Process**: Run one server process per database
- **Migration after a restart**: A historical migration is left paused and is never resumed automatically
- **Schedule Checks**: Operating schedules (hours, working days, holidays) use the rule's IANA time zone, UTC when unset; rules run every day by default
- **Schedule Bypass**: Manual sync and migration operations bypass schedule checks
- **Retention**: Default cleanup of COMPLETED jobs (24h), FAILED jobs (30d), sync_logs and finished migrations' record lists (30d)
- **Data Center**: Set `ALLOW_CUSTOM_PROVIDER_HOSTS=true` for Jira Data Center

---

## 📈 Performance

**Architecture Optimizations:**
- SQLite WAL mode for concurrent access
- In-memory mutex locks for sync coordination
- Background queue workers for non-blocking operations
- Automatic retry with exponential backoff
- SHA-256 hashing for change detection
- SSRF-safe attachment downloads

Measured with 10,000, 100,000 and 1,000,000 synthetic links: see [Performance](docs/performance.md) for the results, their limits and how to repeat them.

---

## 🔗 Related

**Documentation:**
- [Architecture](docs/architecture.md) — Detailed system design and data flow
- [Sync Engine](docs/sync-engine.md) — Deep dive into bidirectional sync logic
- [Database Schema](docs/database.md) — Complete SQLite schema reference
- [API Reference](docs/api-reference.md) — Full REST API specification
- [Deployment Guide](docs/deployment.md) — Production setup instructions
- [Migration Guide](docs/migration.md) — Historical data backfill
- [Performance](docs/performance.md) — Benchmark method, results and size limits
- [Setup Guide](docs/setup-guide-ua.md) — Step-by-step installation and configuration

**Atlassian Forge Apps:**
- [it-operations-forge-deletion-log](https://github.com/otolochko/it-operations-forge-deletion-log) — Deletion log for Jira
- [it-operations-forge-assets-export](https://github.com/otolochko/it-operations-forge-assets-export) — Asset export for Jira
- [it-operations-forge-assets-backup](https://github.com/otolochko/it-operations-forge-assets-backup) — Asset backup for Jira

---

## 📜 License

This project is licensed under the **[MIT License](LICENSE)**.

Vendored third-party front-end assets in [`public/vendor/`](public/vendor/README.md) remain under their respective licenses (MIT, ISC, SIL OFL 1.1, and CC BY 4.0), with full license texts included in each package directory.

---

## 🤝 Contributing

Contributions are welcome! Please feel free to submit issues, feature requests, or pull requests.
