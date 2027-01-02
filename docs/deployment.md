# Deployment Guide

This guide details the deployment, configuration, and operation of the **Jira ⟷ Freshworks (Freshservice & Freshdesk) Sync Hub**. The sync engine is designed for high reliability, minimal resource footprint, and zero vendor lock-in.

---

## Table of Contents
- [1. Prerequisites](#1-prerequisites)
- [2. Environment Configuration](#2-environment-configuration)
- [3. Local Development](#3-local-development)
- [4. Production Build & Execution](#4-production-build--execution)
- [5. Docker Deployment](#5-docker-deployment)
  - [Multi-Stage Dockerfile Architecture](#multi-stage-dockerfile-architecture)
  - [Docker Compose Orchestration](#docker-compose-orchestration)
  - [Operational Commands](#operational-commands)
  - [Monitoring](#monitoring)
- [6. Scheduled Sync Setup](#6-scheduled-sync-setup)
  - [Maintenance windows](#maintenance-windows)
- [7. Data Persistence & SQLite Architecture](#7-data-persistence--sqlite-architecture)
  - [WAL (Write-Ahead Logging) Mode](#wal-write-ahead-logging-mode)
  - [Persistent Storage & Volume Mounts](#persistent-storage--volume-mounts)
  - [Database Backups](#database-backups)
    - [Built-in backups](#built-in-backups)
    - [Off-site copies with rclone](#off-site-copies-with-rclone)
    - [Restore procedure](#restore-procedure)
    - [Rotating the encryption key](#rotating-the-encryption-key)
    - [Lost encryption key](#lost-encryption-key)
  - [Database Size and VACUUM](#database-size-and-vacuum)

---

## 1. Prerequisites

Before installing and deploying the sync hub, ensure your host environment satisfies the following requirements:

| Requirement | Supported Version | Notes |
| :--- | :--- | :--- |
| **Node.js** | `>= 22.0.0 LTS` | `.nvmrc` pins `22.24.0`; Docker uses the exact `node:22.24.0-alpine` tag |
| **npm** | `>= 10.x` | Bundled with Node.js 22 |
| **Native Build Tools** *(Local build only)* | `python3`, `make`, `g++` | Required by `better-sqlite3` to compile native C++ Node-API bindings on Linux/macOS |
| **Docker** *(Container deployment)* | `>= 24.0.0` | With Docker Compose v2 (`docker compose`) |

> [!NOTE]
> If using `nvm` (Node Version Manager), run `nvm use` in the repository root to automatically switch to the designated Node.js 22 LTS release.

---

## 2. Environment Configuration

The service loads environment variables from a `.env` file located in the root directory. Copy the template to start:

```bash
cp .env.example .env
```

### Environment Variable Reference

```ini
# Runtime configuration
PORT=3000
HOST=0.0.0.0
NODE_ENV=production
DB_PATH=./data/sync.db   # /app/data/sync.db in Docker
LOG_LEVEL=info
MANAGEMENT_API_TOKEN=<independent-random-secret>
SETTINGS_ENCRYPTION_KEY=<optional-encryption-secret>
# SETTINGS_ENCRYPTION_KEY_PREVIOUS=<old-encryption-secret>   # key rotation only: see "Rotating the encryption key"
ALLOW_INSECURE_LOCAL=false

# Optional overrides (defaults shown)
# BIND_ADDRESS=127.0.0.1
# SESSION_TTL_HOURS=24
# QUEUE_CONCURRENCY=3
# ALLOW_CUSTOM_PROVIDER_HOSTS=false
# TRUST_PROXY=
# RETENTION_COMPLETED_JOBS_HOURS=24
# RETENTION_FAILED_JOBS_DAYS=30
# RETENTION_LOGS_DAYS=30
# TRACE_RETENTION_HOURS=24         # debug traces: hours kept (1-168); Settings → Debug trace retention overrides it
# TRACE_FAILED_RETENTION_DAYS=7    # days kept for traces of failed executions (1-30)
# TRACE_MAX_MB=1024                # size cap of the trace file (100-102400)
```

Generate the management secret with `openssl rand -hex 32` and put it in `.env`. Startup requires this token unless the loopback-only development bypass is enabled. Browsers sign in at `/login` (`POST /api/login`), which sets an `HttpOnly`, `SameSite=Strict` session cookie backed by the SQLite `sessions` table (`SESSION_TTL_HOURS`, default 24 hours; `Secure` is added automatically when `req.protocol === 'https'`). API scripts and `curl` clients send `Authorization: Bearer <MANAGEMENT_API_TOKEN>`. `/api/health` is public.

Hardening applied by the server:

- **Failed-auth limiter:** after 20 wrong management tokens from one client IP within 5 minutes (shared across `POST /api/login` and `Authorization: Bearer` requests), every request from that IP gets `429` with `Retry-After` until the window ends, whatever token it sends. Missing or expired session cookies and `/api/health` are never counted. State is in memory (at most 1000 tracked addresses; when full, all untracked addresses share one further budget of 20). The limiter keys on the connection's IP, so **behind a reverse proxy or tunnel set `TRUST_PROXY`** to the proxy's IP/CIDR as seen by the service (or `true` if the port is reachable only through the proxy). Without `TRUST_PROXY`, every client shares the proxy's address and `X-Forwarded-Proto: https` is ignored — causing `Secure` cookies to be omitted and browser `Origin` checks on mutations to fail with `403`. A token shorter than 32 characters logs a startup warning.
- **CSRF & Cache control:** cookie-authenticated `POST`/`PUT`/`PATCH`/`DELETE` requests (as well as `POST /api/login` and `POST /api/logout`) require an exact same-origin `Origin` header (`403` otherwise); `Authorization: Bearer` calls do not require `Origin`. `/`, `/login`, and `/api/*` send `Cache-Control: no-store`.
- **Security headers** on every response (API and static files): `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` and a `Content-Security-Policy` restricted to same-origin resources: scripts and styles load only from files (`script-src 'self'` and `style-src 'self'`; the pages have no inline scripts or styles, and the Alpine.js CSP build parses the dashboard's expressions without `eval`). HSTS is not sent because TLS terminates at the reverse proxy, which should set `Strict-Transport-Security`.
- **Vendored assets:** Alpine.js (the CSP build), the Geist fonts, Lucide icons and Font Awesome Brands are served from `public/vendor/` (versions and checksums in `public/vendor/README.md`); the dashboard loads nothing from CDNs.

Jira and Freshworks credentials (named connections on the dashboard's Connections tab) and notification credentials are configured through the dashboard/API and persisted in SQLite; the service does not load `JIRA_*`, `FRESH_*`, or `ALERT_*` environment variables. Set the service account ID / agent ID of each connection for bot echo filtering. On upgrade, the single Jira and Freshworks settings of earlier versions are not carried over: create connections and assign them to your integrations (they are skipped until then).

For isolated local development only, set `HOST=127.0.0.1` and `ALLOW_INSECURE_LOCAL=true`. This bypass is rejected on non-loopback bind addresses. Docker deployments require the management token.

`QUEUE_CONCURRENCY` (default 3, `1`–`10`) is how many queue jobs run at once. The running jobs share each provider site's rate limit: the clients pace themselves per site, so on a throttled site each job takes longer, several jobs can meet the same HTTP 429, and request-heavy jobs come closer to the 15-minute job watchdog. Each attachment transfer buffers up to 25 MB, so peak memory grows with the value. Lower it (or set `1`, one job at a time as before) for low rate-limit plans (Jira Cloud Free, trial Freshworks plans) or small containers.

Run **one server process per database file**. Startup recovers interrupted queue jobs, leaves interrupted migrations `PAUSED` (an operator resumes them; a link reconcile or a migration from an older version is marked failed) and marks those being cancelled (`CANCELLING`) cancelled; do not share the database between replicas. SIGINT/SIGTERM stops every queue slot from claiming at once, waits for all running queue jobs (up to `QUEUE_CONCURRENCY`), pauses running migrations (a link reconcile is cancelled), and waits for in-flight migration operations before closing SQLite. Compose allows five minutes for shutdown, but the process itself waits at most 60 s for requests and downloads in progress, the slowest running job and other background work and then exits with code 1; interrupted jobs are requeued at the next startup and creation markers cover in-flight creations. Remote operations still have an ambiguity window if a provider accepts a write but the response is lost; monitor recovered work for duplicates.

---

## 3. Local Development

For local development and debugging, execute the following commands:

```bash
# 1. Install dependencies (including devDependencies)
npm install

# 2. Build the dashboard stylesheet and browser code (generates public/tailwind.css and public/assets/)
npm run build:css
npm run build:web

# 3. Start server in development watch mode
npm run dev

# 4. (Optional, separate terminals) rebuild CSS when editing public/index.html, and browser code when editing src/web
npm run dev:css
npm run dev:web
```

The `npm run dev` script leverages `tsx watch` to monitor changes in `src/` and hot-reload the Fastify server. Output is piped through `pino-pretty` with syntax highlighting and timestamps.

Once started, access the real-time dark console interface at:
```
http://localhost:3000
```

---

## 4. Production Build & Execution

To run the application natively in a production environment without containers:

```bash
# 1. Clean install production and build dependencies
npm ci

# 2. Build Tailwind CSS (public/tailwind.css), bundle the browser code (public/assets) and compile TypeScript into dist/
npm run build

# 3. Prune devDependencies to reduce memory footprint
npm prune --omit=dev

# 4. Start the production server
NODE_ENV=production npm start
```

In production mode (`NODE_ENV=production`), Fastify disables pretty-printing and outputs structured JSON logs suitable for log aggregators (e.g., Datadog, Grafana Loki, AWS CloudWatch).

---

## 5. Docker Deployment

### Multi-Stage Dockerfile Architecture

The included `Dockerfile` uses a multi-stage Alpine build to minimize image size, harden security, and isolate build-time dependencies:

```dockerfile
# Keep in sync with .nvmrc (22.24.0). Tag pinned; no digest pinned (not verified).
# Each build stage copies only its own inputs, so an edit reruns only the stages that read it:
# package*.json -> deps (and everything); src/web -> css, web; public/** -> css;
# src/types -> web, server; other server code and tsconfig*.json -> server; src/tests, docs -> nothing.
FROM node:22.24.0-alpine AS deps

WORKDIR /app

# Install build dependencies for better-sqlite3 native compilation
RUN apk add --no-cache python3 make g++

# Manifests only: a source or config edit never reinstalls dependencies.
COPY package.json package-lock.json ./
RUN npm ci

# Runtime dependencies depend on the manifests only, so code edits reuse this layer.
FROM deps AS prod-deps
RUN npm prune --omit=dev

# Tailwind scans public/index.html, public/login.html and src/web/**/*.ts (content in tailwind.config.cjs);
# keep these COPY lines in step with it. The chmod repairs local file modes for the non-root runtime user.
FROM deps AS css
COPY tailwind.config.cjs ./
COPY public ./public
COPY src/web ./src/web
RUN npm run build:css && chmod -R a+rX ./public

# Browser bundles: src/web and the shared API types it imports (src/types).
FROM deps AS web
COPY scripts/build-web.mjs ./scripts/
COPY src/types ./src/types
COPY src/web ./src/web
RUN npm run build:web

# Server: the src entries tsconfig.build.json compiles (not web, tests or fixtures). Add a new top-level src entry here.
FROM deps AS server
COPY tsconfig.json tsconfig.build.json ./
COPY src/server.ts ./src/
COPY src/types ./src/types
COPY src/db ./src/db
COPY src/routes ./src/routes
COPY src/services ./src/services
COPY src/cli ./src/cli
RUN npx tsc -p tsconfig.build.json

# Production runtime image
FROM node:22.24.0-alpine AS runner

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV HOST=0.0.0.0
ENV DB_PATH=/app/data/sync.db

RUN apk add --no-cache tzdata

# Directory for SQLite database persistence
RUN mkdir -p /app/data && chown -R node:node /app/data

# Least to most often changed: an edit rebuilds only the layers from its own down.
# Reuse native modules compiled on the same Node/Alpine image.
COPY --from=prod-deps /app/node_modules ./node_modules
COPY package*.json ./
COPY --from=css /app/public ./public
COPY --from=web /app/public/assets ./public/assets
COPY --from=server /app/dist ./dist

# Build shown in the dashboard and the startup log (`git describe`; .git is not in the build context).
# Last, so a new value reuses every layer above.
ARG APP_BUILD=
ENV APP_BUILD=$APP_BUILD

USER node
EXPOSE 3000

# /api/health is public; busybox wget ships with alpine (no extra packages).
# wget exits non-zero on non-2xx responses. Shell form so ${PORT} expands.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/api/health" || exit 1

CMD ["node", "dist/server.js"]
```

#### Key Highlights of the Container Architecture:
- **Zero Native Build Tools in Runner**: `python3`, `make`, and `g++` are completely stripped from the final runtime image, drastically reducing the CVE attack surface.
- **Non-Root Execution**: Runs under the unprivileged `node` user (UID 1000).
- **Pinned Base Image**: Both `FROM node:…` lines (`deps` and `runner`; the other stages build on `deps`) use `node:22.24.0-alpine`, matching `.nvmrc`. Only the tag is pinned; no digest is pinned. Bump the tag and `.nvmrc` together.
- **Layer Caching**: Each build stage copies only its own inputs, so a rebuild reruns only the stages an edit touches: a server change recompiles only `dist`, a dashboard change in `src/web` rebuilds only the CSS and the browser bundles, a test or docs change rebuilds nothing, `npm ci` reruns only when `package.json` or `package-lock.json` changes, and the 70 MB `node_modules` layer is reused while the installed packages stay the same. The generated `public/tailwind.css` and `public/assets` are docker-ignored for the same reason. Nothing needs BuildKit: the legacy builder builds the same image, only sequentially. When a build gains an input (for example a new Tailwind `content` path or a new top-level folder under `src` for the server), add it to that stage's `COPY` lines ([Project Pitfalls §26](project-pitfalls.md)).
- **Health Check**: The runner stage defines a `HEALTHCHECK` (busybox `wget` against `http://127.0.0.1:${PORT}/api/health`; every 30s, 5s timeout, 20s start period, 3 retries). `docker compose ps` shows `healthy`/`unhealthy`.
- **Embedded Static Dashboard**: Front-end assets from `public/` are served directly by Fastify (`@fastify/static`), requiring no separate Nginx reverse proxy for static files.

---

### Docker Compose Orchestration

The `docker-compose.yml` provides a production-ready container definition with named Docker volume storage for database durability:

```yaml
services:
  jira-freshservice-sync:
    build:
      context: .
      dockerfile: Dockerfile
    container_name: jira-freshservice-sync
    restart: unless-stopped
    stop_grace_period: 5m
    ports:
      # Loopback by default: the management API is plain HTTP. Put a TLS reverse proxy in front
      # for remote access; set BIND_ADDRESS=0.0.0.0 only behind a firewall / TLS proxy on another host.
      - "${BIND_ADDRESS:-127.0.0.1}:${PORT:-3000}:3000"
    environment:
      - NODE_ENV=production
      - PORT=3000
      - HOST=0.0.0.0
      - DB_PATH=/app/data/sync.db
      - LOG_LEVEL=${LOG_LEVEL:-info}
      - MANAGEMENT_API_TOKEN=${MANAGEMENT_API_TOKEN:?Set MANAGEMENT_API_TOKEN}
      - SESSION_TTL_HOURS=${SESSION_TTL_HOURS:-24}
      - QUEUE_CONCURRENCY=${QUEUE_CONCURRENCY:-3}
      - SETTINGS_ENCRYPTION_KEY=${SETTINGS_ENCRYPTION_KEY:-}
      - SETTINGS_ENCRYPTION_KEY_PREVIOUS=${SETTINGS_ENCRYPTION_KEY_PREVIOUS:-}
      - TRUST_PROXY=${TRUST_PROXY:-}
      - ALLOW_CUSTOM_PROVIDER_HOSTS=${ALLOW_CUSTOM_PROVIDER_HOSTS:-false}
      - RETENTION_COMPLETED_JOBS_HOURS=${RETENTION_COMPLETED_JOBS_HOURS:-24}
      - RETENTION_FAILED_JOBS_DAYS=${RETENTION_FAILED_JOBS_DAYS:-30}
      - RETENTION_LOGS_DAYS=${RETENTION_LOGS_DAYS:-30}
    volumes:
      # Persistent storage for SQLite database (mappings, sync links, logs)
      - ./data:/app/data
```

#### Data Directory Permissions

The image runs as the non-root `node` user (UID 1000) and writes the database to `/app/data/sync.db`, which Compose bind-mounts from `./data`. If `./data` does not exist when the stack first starts, Docker creates it owned by `root:root`, and the container then crash-loops (`Restarting`) with `unable to open database file`, so the port never opens.

Create the directory yourself before the first start, or fix the owner afterwards:

```bash
mkdir -p data                    # before the first start, as the user with UID 1000
sudo chown -R 1000:1000 data     # if Docker already created it as root
docker compose restart jira-freshservice-sync
curl -i http://127.0.0.1:${PORT:-3000}/api/health
```

If your deploy user has a different UID, `chown` to `1000:1000` anyway: the UID that matters is the container's, not the host user's.

#### Network Exposure, SSH Tunneling, and TLS

The container serves plain HTTP on port `3000`. By default Compose publishes the port on the host loopback only (`BIND_ADDRESS=127.0.0.1`, so `http://127.0.0.1:3000`).

Two supported deployment patterns:

1. **Private VPS without HTTPS (SSH tunnel — recommended when no domain/TLS is configured):** keep `BIND_ADDRESS=127.0.0.1` and `TRUST_PROXY` unset, and forward the port locally over SSH:
   ```bash
   ssh -L 3000:127.0.0.1:3000 user@your-vps
   ```
   Open `http://localhost:3000` in your browser. Traffic is encrypted over SSH, and session cookies work over HTTP without `Secure`. (If you expose plain HTTP directly on a private network with `BIND_ADDRESS=0.0.0.0` behind an IP allowlist, keep `TRUST_PROXY` unset so cookies omit `Secure` and `Origin` checks match `http://`.)
2. **Reverse proxy / Dokploy (Traefik, nginx, Caddy) with HTTPS:** terminate TLS at the proxy and forward `X-Forwarded-Proto: https` and `X-Forwarded-For`. Set **`TRUST_PROXY=true`** (when the container port is reachable only through the proxy network, as in Dokploy/Traefik) or the proxy IP/CIDR. This enables `Secure` on session cookies, aligns `Origin` CSRF validation with `https://`, and preserves real client IPs for the failed-login limiter. Run the proxy on the same host against `127.0.0.1:${PORT}`, or set `BIND_ADDRESS=0.0.0.0` only behind a firewall or trusted proxy network.

---

### Prebuilt Container Images (GHCR)

Stable [GitHub Releases](https://github.com/otolochko/jira-freshservice-sync/releases) publish multi-arch (`linux/amd64`, `linux/arm64`) images to `ghcr.io/otolochko/jira-freshservice-sync` with tags `X.Y.Z`, `X.Y`, `X`, and `latest`.

To run the published release image with Docker Compose instead of building locally, replace the `build:` block in `docker-compose.yml` with `image: ghcr.io/otolochko/jira-freshservice-sync:3` (or pin an exact version such as `:3.1.0`):

```bash
# Pull the latest matching release and recreate the container
docker compose pull
docker compose up -d
```

Before upgrading across minor or major versions, review [CHANGELOG.md](../CHANGELOG.md) for upgrade notes and ensure a recent SQLite backup exists in `./data/backups/`. To roll back, read the rollback note of the newer version in the changelog, then point `image:` at the previous version tag (and restore the matching backup if a schema migration ran). Settings that the older version does not know stop working, for example the field conditions and maintenance windows of 3.1.0. When rolling back from a release with the concurrent queue (JFSHD-124) to an earlier one, run this first, with the service stopped, so the older build claims the waiting jobs in its own order (it would otherwise run the jobs written by the newer build, tiers 10–40, after its own `0`/`1` jobs):

```bash
sqlite3 ./data/sync.db "UPDATE queue_jobs SET priority = CASE WHEN priority <= 20 THEN 0 ELSE 1 END WHERE priority >= 10;"
```

---

### Operational Commands

```bash
# Build image and start container in background, recording the version (git describe) it was built from
npm run docker:up
# The same without npm; leaving out APP_BUILD shows "(unknown build)"
APP_BUILD=$(git describe --tags --always --dirty) docker compose up -d --build

# See which version is running
docker compose logs jira-freshservice-sync | grep 'Sync Hub version'

# Inspect running container status
docker compose ps

# Follow real-time application logs
docker compose logs -f jira-freshservice-sync

# Recreate after editing environment variables in .env
docker compose up -d --force-recreate jira-freshservice-sync

# Stop and remove containers (data remains intact in ./data)
docker compose down

# Execute a shell inside the container for diagnostics
docker compose exec jira-freshservice-sync sh

# Export the integration rules to a file (sync-hub CLI: docs/tools-and-scripts.md, section 5)
docker compose exec -T jira-freshservice-sync node dist/cli/syncHub.js config export > rules.json
```

---

### Monitoring

`GET /api/health` is the public liveness probe (Docker `HEALTHCHECK`); it answers 503 when SQLite does not respond. `GET /api/health/details` and `GET /api/metrics` need the management token. Scrape metrics with Prometheus:

```yaml
scrape_configs:
  - job_name: sync-hub
    metrics_path: /api/metrics
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/sync-hub-token   # file containing MANAGEMENT_API_TOKEN
    static_configs:
      - targets: ['sync-hub:3000']
```

Suggested alerts:

- `sync_hub_up == 0` - the database is not answering.
- `sync_hub_polling_error == 1 and on(integration_id) sync_hub_integration_active == 1` - a polling cycle of an active integration is failing (for longer than a few minutes).
- `sync_hub_queue_jobs{status="FAILED"} > 0` - failed jobs need attention (retry from the dashboard or `POST /api/queue/retry-all`).
- `sync_hub_queue_oldest_due_job_age_seconds > 900 unless on() (sync_hub_maintenance_paused == 1 or time() - sync_hub_maintenance_resumed_timestamp_seconds < 900)` - the queue is stuck (jobs of a rate-limited site are parked, not due, so a rate-limit pause does not trigger it; the `unless` keeps a [maintenance pause](#maintenance-windows) or a window of every rule quiet, and the 15 minutes after its end while the backlog drains, the same grace health gives; jobs that a window of one connection holds do not count in the gauge; `sync_hub_maintenance_resumed_timestamp_seconds` also moves at the end of such a window, so this alert is then quiet for every rule for 15 minutes, while health gives these minutes only to the rules that were held).
- `sync_hub_maintenance_windows_awaiting_resume > 0` - a [window](#planned-windows) with a manual end is past its planned end and still holds sync until an operator resumes it. No other alert shows this: the rules it holds count as inactive, health stays `ok` and the Inbox has no item. Set `for:` to the overrun you accept.
- `increase(sync_hub_rate_limit_pauses_total[30m]) > 10` - a provider keeps rate limiting that connection's site (pick the threshold for your traffic; with `QUEUE_CONCURRENCY` above 1, several running jobs can each meet and count the same throttling event; the remaining-seconds gauge drops to 0 between pauses, so it is not suited to a `for:` duration).
- `(time() - sync_hub_polling_last_success_timestamp_seconds > 900) and on(integration_id) sync_hub_integration_active == 1 unless on() (time() - sync_hub_maintenance_resumed_timestamp_seconds < 900)` - polling stalled. The join skips disabled integrations, integrations without connections, those outside their operating schedule, where polling deliberately does not run, and every integration that the maintenance pause or a window holds; the `unless` gives the first catch-up cycles 15 minutes after a pause or window ends (it applies to every integration, also after a window of one connection; health uses its own polling grace, max(3 × interval, 600 s) counted from the end).
- `(time() - sync_hub_polling_checkpoint_timestamp_seconds > 3600) and on(integration_id) sync_hub_integration_active == 1 unless on() (sync_hub_maintenance_paused == 1 or time() - sync_hub_maintenance_resumed_timestamp_seconds < 900)` - discovery lag: the checkpoint, the point up to which changes were discovered and queued, is more than an hour behind. A catch-up after a partial Freshworks scan keeps the last success fresh while the checkpoint stays behind, so the stalled-polling alert above does not see it; pick the threshold above the lag you accept after downtime. The same join and `unless` apply as above.

The debug trace file is information only: `traceStore` in `GET /api/health/details` (`enabled`, `sizeBytes`, `walBytes`, `traceCount`, `lastEvictionAt`) and the gauge `sync_hub_trace_store_bytes{file="main"|"wal"}` (only while the file is open) show its size. `enabled: false` means the file could not be opened and nothing is traced; sync is not affected and the status does not degrade. A recent `lastEvictionAt` means the size cap (`TRACE_MAX_MB`) is evicting traces younger than the retention: raise the cap or lower the retention. See [Database §3.18](database.md#318-the-trace-file-tracesdb).

See the [API reference](api-reference.md#get-apimetrics) for all metrics.

## 6. Scheduled Sync Setup

Create a Jira and a Freshworks connection on the dashboard's Connections tab, create an integration that uses them, and enable it. Pick the polling interval in the rule's General stage (default 2 minutes). Initial activation picks up recent changes; use Bulk Migration for older unlinked tickets. Existing checkpoints catch up after downtime.

No provider webhook, public callback URL, tunnel, or inbound token is needed. Old `/api/webhooks/*` endpoints have been removed. The dashboard's Settings page displays polling progress and discovery errors. See [Scheduled Synchronization](polling.md) for checkpointing, scheduling, retries, and linked-record checks.

### Maintenance windows

Before a planned Jira or Freshworks outage, or while you rework several rules, hold sync instead of disabling rules. For work at a known time, [plan a window](#planned-windows). To stop now until you say otherwise, use the pause: **Settings → Maintenance pause → Pause sync**, or

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -H "Content-Type: application/json" \
  -X POST http://localhost:3000/api/settings/maintenance -d '{"paused": true}'
```

1. Polling, the queue worker and historical migrations hold, and an amber banner on every dashboard tab shows since when. The queue jobs (up to `QUEUE_CONCURRENCY`) and a migration item that were running finish first: a running migration finishes the item it is on (with its comments, attachments and sub-tasks) and then waits, and `queue.processing` does not count it. If no write may happen any more, wait until `queue.processing` in `GET /api/health/details` is 0, and do not run a historical migration across the window: while it waits it stays `RUNNING`, and no field shows a migration item in flight. `queue.processing` counts the jobs of all rules. For a window of one connection, ask `GET /api/queue?status=processing&integrationId=<rule id>` for each rule it holds instead, and wait until `total` is 0. `processedItems` changes only after an item's whole sync has finished, and a cancelled task stays `CANCELLING` while the item already being synced completes its writes; it turns `CANCELLED` only once that item's sync has ended, so wait for `CANCELLED`, not for the cancel's answer. A pause works the same way (`PAUSING`, then `PAUSED`). Pause or cancel running migrations well before the window, or let them finish first.
2. Waiting jobs use no retry attempts and nothing fails, so no failure alerts are sent. Manual pushes, resyncs, retries and manual sync are accepted and queued. Poll Now, starting a migration and linking an existing pair with pairing artifacts (the dashboard's default) are refused with 409, because the artifacts would be written to Jira and Freshworks at once; link without pairing artifacts, or after the resume. Health stays `ok`, `sync_hub_maintenance_paused` is 1 and `sync_hub_integration_active` is 0, which keeps the suggested alerts above quiet.
3. The pause is stored in the database, so restarts keep it (the log says `Sync is paused for maintenance` at startup).
4. Resume with **Resume sync** (banner or Settings) or `{"paused": false}`. Polling checkpoints did not move, so the first cycle reads the whole paused window, and the queue drains its backlog; health counts staleness and the queue wait from the resume. The raw metrics do not: the suggested alerts stay quiet for 15 minutes through `sync_hub_maintenance_resumed_timestamp_seconds`; alert rules of your own built on `sync_hub_queue_oldest_due_job_age_seconds` or `sync_hub_polling_last_success_timestamp_seconds` need the same `unless`.

#### Planned windows

Plan a window in **Settings → Maintenance windows → Plan a window** (check it, then save), or

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" -H "Content-Type: application/json" \
  -X POST http://localhost:3000/api/settings/maintenance/windows \
  -d '{ "connectionId": null, "start": "2027-01-09T22:00", "end": "2027-01-10T01:00", "timezone": "Europe/Kyiv", "resumeMode": "AUTO", "reason": "Jira upgrade" }'
```

`start` and `end` are times of `timezone`, not of the server ([fields and clock changes](configuration.md#26-maintenance-pause-maintenance_paused)). A window for one connection holds only the rules that use it; another connection to the same site is not covered. Send the same body to [`…/windows/preview`](api-reference.md#post-apisettingsmaintenancewindowspreview) first to see the instants and the rules.

- A window holds what the pause holds, for its rules; points 1 and 2 above apply to them. A running job or migration item finishes after the start, so plan the start early enough.
- `AUTO` resumes by itself at the end. `MANUAL` stays held until **Resume sync** or [`…/:id/end`](api-reference.md#post-apisettingsmaintenancewindowsidend): use it when the work may run late, and alert on `sync_hub_maintenance_windows_awaiting_resume` so that a forgotten one is noticed.
- The log names each window in effect at startup.
- The suggested alerts: under a window of every rule `sync_hub_maintenance_paused` is 1, as under the pause. Under a window of one connection it stays 0; its rules have `sync_hub_integration_active` 0 and their jobs are left out of `sync_hub_queue_oldest_due_job_age_seconds`, so the alerts of the other rules stay live until it ends. Its end moves `sync_hub_maintenance_resumed_timestamp_seconds`, so alerts with that `unless` are then quiet for every rule for 15 minutes. `sync_hub_queue_jobs{status="FAILED"}` is not silenced.

---

## 7. Data Persistence & SQLite Architecture

### WAL (Write-Ahead Logging) Mode

The sync hub uses [`better-sqlite3`](https://github.com/WiseLibs/better-sqlite3) running in **WAL (Write-Ahead Logging) mode**:

```typescript
this.db.pragma('journal_mode = WAL');
this.db.pragma('foreign_keys = ON');
```

#### Operational Advantages of WAL:
- **High Concurrency**: Readers never block writers, and writers never block readers. Polling job enqueue continues without delay even while background workers process jobs.
- **Fast Sequential I/O**: Changes are committed by appending to a `-wal` file rather than rewriting pages in the main database file.
- **Crash Recovery**: Transactions committed to the WAL are durable across power failures or container restarts.

In addition to `sync.db`, SQLite generates two temporary companion files in `./data`:
- `sync.db-wal` (Write-ahead transaction log)
- `sync.db-shm` (Shared memory index)

The [debug traces](sync-engine.md#19-debug-traces) are kept in a separate database in the same directory: `sync.traces.db` with its own `sync.traces.db-wal` and `sync.traces.db-shm` (mode `0600`). It is not part of [backups](#database-backups) and holds no credentials, but its lines carry record data (descriptions, comments, field values), so treat the volume accordingly. It may be deleted **only while the service is stopped**; the server creates an empty one at the next start. Deleting it loses only the traces.

---

### Persistent Storage & Volume Mounts

The database stores all critical state:
- `connections`: Named Jira and Freshworks credentials (encrypted when `SETTINGS_ENCRYPTION_KEY` is set).
- `settings`: Notification configurations and retention.
- `integrations`: Mapping rules, status/priority matrices, trigger filters.
- `sync_links`: Jira issue key ⟷ Freshworks ticket ID pairings and payload hashes.
- `creation_intents`: Pre-POST remote creation reservations and marker recovery state.
- `side_effect_intents`: Durable reservations for non-idempotent comment, attachment, and task writes.
- `synced_tasks`: Jira subtasks ⟷ Freshservice child tasks hierarchy.
- `synced_comments`: Bridged comment/note IDs, content hashes (for edit detection), and visibility flags.
- `synced_attachments`: Transferred regular attachments and inline-image hash/ID registry.
- `queue_jobs`: Asynchronous jobs, retry counters, and dead-letter queue.
- `migration_tasks` and `migration_items`: Historical migration progress, counters, errors, and the listed records with their outcomes; a stopped migration is resumed by an operator.
- `polling_state`: Per-rule/direction incremental checkpoints, completed discovery times, the scan result of the last completed cycle (`last_scan`, `FULL` or `PARTIAL`), reconciliation times, cooldowns, and errors.
- `sync_logs`: Historical audit trails.

Not in this database: the debug traces (`sync.traces.db`, see above).

**Sizing the volume for traces.** One trace is written per queue job execution and per polling cycle, so the count per day is roughly the number of polling cycles (every polling interval, per rule and direction) plus the number of job runs. Linked-record sweeps queue every active pair every 15 minutes, which is about 192 runs per pair per day for a bidirectional rule; a run that changes nothing keeps only its `INFO` lines and is small, but a run that writes to a provider stores its payloads and responses (up to about 1.25 MB per trace before compression). The `TRACE_MAX_MB` cap (default 1024 MB, plus the write-ahead log) bounds the file: above it the oldest traces that did not fail are evicted first. Plan the free space for the cap, not for the average.

#### Volume Permissions:
`docker-compose.yml` mounts `./data:/app/data` (which exists in git checkouts via `data/.gitkeep`). The container runs as `node` (UID `1000`), so ensure the host `./data` directory is readable and writable by UID `1000`:

```bash
mkdir -p data
sudo chown -R 1000:1000 data
```

Without this ownership on a bind mount, the container user cannot create or write `sync.db` (and its `-wal`/`-shm` files) and startup fails.

---

### Database Backups

#### Built-in backups

The service creates consistent online backups of the SQLite database (SQLite's backup API, safe while synchronization is running; no downtime).

- **Location:** `backups/` next to the database file, i.e. `./data/backups` on the host with the default compose bind mount.
- **File names:** `sync-YYYYMMDDTHHMMSSZ.db` (UTC). A backup is written to a hidden `.sync-....db.tmp` file and renamed when complete, with mode `0600`; leftover temp files are removed at startup.
- **Schedule:** enabled by default, every 24 hours, keeping the newest 7. A timer checks every 10 minutes (first check about 2 minutes after startup) and backs up when the newest backup is older than the interval.
- **Rotation:** only the newest N files matching the naming pattern are kept; other files in the directory are never touched.
- **Settings:** Settings tab, "Database backup" card (enable, interval 1-168 hours, keep 1-90, "Back up now", list of backups). Failures are logged and raise a "Database backup failed" alert. It is a system alert: the alert destinations with **System alerts** ticked (the default) receive it.
- **Download:** the dashboard offers downloads only when `SETTINGS_ENCRYPTION_KEY` is set. Without it the file would contain the Jira and Freshworks credentials in plaintext. Each file is checked on its own: a backup written before the key was set (any stored credential not `enc:v1:`) stays non-downloadable (403) even after the key is configured; it rotates out normally. Even with the key, the file still contains ticket data (field snapshots, sync logs) in plaintext, so treat it as confidential.
- **Keep the encryption key separately:** with encryption on, a backup is useless without the same `SETTINGS_ENCRYPTION_KEY`. Store the key in a password manager, not only in the server's `.env`. If it is lost anyway, see [Lost encryption key](#lost-encryption-key). A backup made before a key rotation needs the key of that time: see [Rotating the encryption key](#rotating-the-encryption-key).
- **Same disk:** these backups protect against corruption and mistakes, not against losing the disk. Use the off-site copy below.

Manual hot backup (fallback, for example before an upgrade):

```bash
# Create an instantaneous consistent snapshot
docker compose exec jira-freshservice-sync \
  node -e "const Database = require('better-sqlite3'); const db = new Database('/app/data/sync.db'); db.backup('/app/data/manual-backup-' + Date.now() + '.db');"
```

Or from the host with the `sqlite3` CLI:
```bash
sqlite3 ./data/sync.db ".backup ./data/manual-backup-$(date +%Y%m%d%H%M%S).db"
```

Name manual files differently from `sync-*.db` so rotation and the off-site copy do not pick them up.

#### Off-site copies with rclone

The optional `backup-offsite` service in `docker-compose.yml` (image `rclone/rclone`, profile `offsite`) copies `./data/backups` to any rclone remote on a loop. It is not started by a plain `docker compose up -d`.

1. **Create the remote.** Run `rclone config` (install rclone on the host, or `docker run --rm -it -v "$PWD/rclone:/config/rclone" rclone/rclone config`), choose `n` (new remote) and:
   - Google Drive: type `drive`, scope `drive.file` (access only to files rclone creates).
   - OneDrive: type `onedrive`.

   You do not need a Google Cloud Console project or a Microsoft Entra app registration: rclone ships its own OAuth client. (For heavy use Google recommends your own client ID; it is optional.)
2. **Headless server.** When `rclone config` asks "Use web browser to automatically authenticate?", answer `n`. On a machine with a browser run `rclone authorize "drive"` (or `rclone authorize "onedrive"`) and paste the printed token into the prompt.
3. **Optional encryption.** Add a second remote of type `crypt` that wraps the drive remote (for example `gdrive:sync-hub-backups`) so the whole file is encrypted before upload, and use the crypt remote below. Back up the crypt passwords separately; without them the copies cannot be read.
4. **Protect the config.** The config lives in `./rclone/rclone.conf` and contains OAuth tokens (the directory is git-ignored): `chmod 600 rclone/rclone.conf`.
5. **Configure and start** (variables in `.env`, see `.env.example`):

   ```bash
   # .env
   RCLONE_REMOTE=gdrive:sync-hub-backups   # remote:path, or a crypt remote
   RCLONE_INTERVAL=3600                    # seconds between runs (default 3600)
   RCLONE_KEEP_DAYS=30                     # delete remote copies older than this (default 30)

   docker compose --profile offsite up -d
   docker compose logs -f backup-offsite
   ```

The sidecar uses `rclone copy`, never `rclone sync`: if the local backup directory is emptied or lost, a sync would delete the cloud copies too. Remote retention is age-based instead: `rclone delete --min-age ${RCLONE_KEEP_DAYS}d` removes only `sync-*.db` files older than `RCLONE_KEEP_DAYS`. The sidecar mounts `./data` read-only and copies `./data/backups` from it (mounting `./data/backups` directly would make Docker create a root-owned directory the service could not write to).

#### Restore procedure

Restoring is manual and replaces the whole database.

> [!WARNING]
> A snapshot older than the latest state lacks the sync links and creation intents made after it, and its polling checkpoints are older. An enabled rule then re-discovers records that were already synchronized and creates a duplicate ticket or issue for each. Prefer the newest backup, start with every integration disabled, and reconcile the links of every rule before enabling any (steps 5–10; [Project Pitfalls §15](project-pitfalls.md#15-restoring-an-older-database-snapshot)).

> [!NOTE]
> The trace file (`data/sync.traces.db`) is not replaced by a restore: leave it where it is. Its traces describe what ran before the restore. An export prints a rule revision only when it is not newer than the trace, so a restored database that lacks a revision shows the rule as "not shown" rather than a wrong one.

1. Stop the service: `docker compose stop`.
2. Move the current database files aside (do not delete them):
   ```bash
   mkdir -p data/replaced
   mv data/sync.db data/sync.db-wal data/sync.db-shm data/replaced/ 2>/dev/null
   ```
3. Copy the chosen backup into place and fix ownership:
   ```bash
   cp data/backups/sync-20260101T020000Z.db data/sync.db   # or a file downloaded from the dashboard / cloud
   sudo chown 1000:1000 data/sync.db
   chmod 600 data/sync.db
   ```
4. Keep the same `SETTINGS_ENCRYPTION_KEY` as when the backup was made; with a different key alone the service refuses to start. A backup made before a [key rotation](#rotating-the-encryption-key) holds the credentials under the old key: keep the new key in `SETTINGS_ENCRYPTION_KEY` and set the old one in `SETTINGS_ENCRYPTION_KEY_PREVIOUS`, and the first start re-encrypts the restored credentials with the new key. If the key of the backup is lost, follow [Lost encryption key](#lost-encryption-key) after the restore.
5. **Required:** disable all integrations before the first start. Polling starts as soon as the server listens, so a rule that is still enabled polls, and can create duplicates, before you could disable it. Recommended: turn the [maintenance pause](#maintenance-windows) on in the same step, so the queue worker claims none of the restored jobs until you resume (link reconcile runs during the pause):
   ```bash
   sqlite3 data/sync.db "UPDATE integrations SET enabled = 0"
   sqlite3 data/sync.db "INSERT INTO settings (key, value) VALUES ('maintenance_paused', json_object('paused', json('true'), 'since', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
   ```
6. Start the service: `docker compose up -d`.
7. Recreate the rules the snapshot lacks (created after it) with their original id, disabled: `POST /api/integrations` with `"id": "<original id>"`, `"enabled": false`, its connections (add the ones the snapshot lacks on the Connections tab first), project, issue type and settings. The id is in the pairing comment of any record the rule paired (`[###jira-sync-hub:<rule id>|<link id>]`) and in the replaced database (`sqlite3 data/replaced/sync.db "SELECT id, name FROM integrations"`); a reconcile of another rule also names it (`carries the pairing marker of rule <id>, which is not in this database`). Under a new id, its pairing tokens name a rule that does not exist, and every record that carries one is reported for review instead of linked.
8. Reconcile the links of **every** rule before enabling **any**: on the Bulk migration tab, **Reconcile links after a restore**, or [`POST /api/integrations/:id/reconcile-links`](api-reference.md#post-apiintegrationsidreconcile-links). It links the pairs proven on both records and writes nothing to Jira or Freshworks. A rule enabled early polls records whose pairs belong to a rule that is not reconciled yet (overlapping rules on the same project) and duplicates them. Without `since` the window starts five minutes before the rule's earliest polling checkpoint; a rule that has none in the snapshot answers `400 since is required…`: pass the time of the backup (`sync-20260101T020000Z.db` → `"since": "2026-01-01T02:00:00Z"`). Wait for each task to end; a `FAILED` task says how to run it again (for an incomplete Freshworks listing, with the `since` it names). A rerun links only what is still unlinked.
9. Review the Activity logs of each rule (Source *Manual*, search `Reconcile`):
   - `Reconcile: needs manual review: …`: pairs the reconcile could not prove or link (one-sided evidence, several counterparts, another rule's pairing marker, a suppressed record). Link the right ones with **Link existing pair** (without pairing artifacts while sync is paused), or reconcile the rule the entry names.
   - `… has no pairing evidence: enabling the rule creates … for it unless its filters exclude it`: link those that already have a counterpart before enabling the rule.
   - Never reject an uncertain creation after a restore without finding the record first: a creation that succeeded after the snapshot has had its marker removed from the record it created, so the marker search finds nothing and a reject creates a duplicate ([Project Pitfalls §28](project-pitfalls.md#28-rejecting-an-uncertain-creation-asserts-that-no-record-has-its-marker)). Resolve needs the marker in the record: put the marker shown in the Inbox back into the description of the record it created, then resolve the intent with that record ([`POST /api/integrations/:id/creation-intents/resolve`](api-reference.md#resolving-uncertain-remote-creations)), or link the pair with **Link existing pair** once it is resolved. Left open, the intent never creates a second record, but its source does not sync. The reconcile already resolves the open intents of the pairs it proves.
10. Resume sync, then re-enable the integrations one at a time and watch the first polling cycles for duplicates. A restored migration that was running or paused is `PAUSED`. Do not resume it (and do not retry the failed records of a restored one) before link reconcile has run for **every** rule: it would sync records whose links the snapshot lacks. What reconcile cannot repair is listed under Known remainders in [Project Pitfalls §15](project-pitfalls.md#15-restoring-an-older-database-snapshot).

#### Rotating the encryption key

To change `SETTINGS_ENCRYPTION_KEY` while the old key is still known, start the service once with both keys. There is no separate command: at that start, one transaction re-encrypts with the new key every stored credential that only the old key decrypts (each connection, the alert destinations, and the legacy `jira_config` / `fresh_config` rows). Values that the new key already decrypts are left as they are, and plaintext values are encrypted as at any start with a key. The downtime is that one restart. If the old key is lost, follow [Lost encryption key](#lost-encryption-key) instead.

1. Create a backup: Settings tab, "Database backup" card, "Back up now". The service does not create one on its own before a rotation.
2. In `.env`, put the new key in `SETTINGS_ENCRYPTION_KEY` and the old key in `SETTINGS_ENCRYPTION_KEY_PREVIOUS`. Store the new key in the password manager, and keep the old one there as long as backups made with it exist (see below).
3. Recreate the container: `docker compose up -d --force-recreate jira-freshservice-sync`. A plain `docker compose restart` keeps the old environment, so the new values would not reach the process. The repository's `docker-compose.yml` passes both variables ([Docker Compose Orchestration](#docker-compose-orchestration)); a compose file copied from an earlier version needs the `SETTINGS_ENCRYPTION_KEY_PREVIOUS` line added. Without Docker, restart the process with both variables set.
4. Check the log (`docker compose logs jira-freshservice-sync`) for `Encryption key rotation complete`.
5. Remove `SETTINGS_ENCRYPTION_KEY_PREVIOUS` from `.env`. No further restart is needed for the rotation: a later start with the variable still set changes nothing.

The start reports the result at log level `info` (the default `LOG_LEVEL`). Keys and stored values are never logged.

| Log line | Meaning |
|---|---|
| `Encryption key rotation complete: the stored credentials that were encrypted with SETTINGS_ENCRYPTION_KEY_PREVIOUS are now encrypted with SETTINGS_ENCRYPTION_KEY; remove SETTINGS_ENCRYPTION_KEY_PREVIOUS` | The rotation is done. The `reencrypted` field is the number of stored values that were re-encrypted at this start. |
| `SETTINGS_ENCRYPTION_KEY_PREVIOUS is set, but no stored credential is encrypted with it; remove it` | Nothing needed the previous key at this start: the rotation was done at an earlier start, or no stored value was encrypted with that key. Remove the variable. |
| Neither line, and the service is running | `SETTINGS_ENCRYPTION_KEY_PREVIOUS` did not reach the process (a plain `docker compose restart`, or a compose file without the variable), or `LOG_LEVEL` is above `info`. |

A start that cannot read a stored credential is refused. The message is printed to the log, the service does not start (with Compose the container keeps restarting and repeats the message), and no stored credential is changed: the transaction is rolled back.

| Message | What to do |
|---|---|
| `Stored credentials could not be decrypted; check SETTINGS_ENCRYPTION_KEY and SETTINGS_ENCRYPTION_KEY_PREVIOUS` | A connection or the alert destinations are encrypted with a key that is neither of the two. Correct `SETTINGS_ENCRYPTION_KEY_PREVIOUS` to the key they were saved with and start again. If that key is lost, follow [Lost encryption key](#lost-encryption-key). |
| `Stored credentials could not be decrypted; check SETTINGS_ENCRYPTION_KEY` | `SETTINGS_ENCRYPTION_KEY` is not the key a connection or the alert destinations were saved with, and no previous key reached the process. Set the old key in `SETTINGS_ENCRYPTION_KEY_PREVIOUS` (step 3 lists why it may not arrive), or put the old key back in `SETTINGS_ENCRYPTION_KEY`. |
| `SETTINGS_ENCRYPTION_KEY_PREVIOUS is set without SETTINGS_ENCRYPTION_KEY; set the new key in SETTINGS_ENCRYPTION_KEY, or remove both` | The start is refused before the database is opened. Set the new key in `SETTINGS_ENCRYPTION_KEY`. To start without a key, leave both variables empty. |

The legacy `jira_config` / `fresh_config` rows never stop a start: when neither key decrypts one, it is left untouched.

Backups after a rotation:

- **Older backups keep the old key.** Every backup made before the rotation (the files in `./data/backups`, downloaded files, off-site copies) still holds the credentials encrypted with the old key. To restore one, keep the new key in `SETTINGS_ENCRYPTION_KEY` and set the old key in `SETTINGS_ENCRYPTION_KEY_PREVIOUS` ([Restore procedure](#restore-procedure), step 4).
- **A new backup:** use "Back up now" after the rotation so that a backup under the new key exists.
- **After a key compromise:** the rotation does not protect what the old key already encrypted. Delete the backups made before the rotation, including the off-site copies (the rclone sidecar never deletes a remote copy because the local file is gone), and replace the provider credentials themselves: the Jira and Freshworks API tokens and keys of the connections and the webhook URLs and keys of the alert destinations.

#### Lost encryption key

Nothing encrypted with a lost `SETTINGS_ENCRYPTION_KEY` can be decrypted again, neither in the database nor in backups made with it; the credentials have to be entered again. Starting with a new key fails with `Stored credentials could not be decrypted; check SETTINGS_ENCRYPTION_KEY` as long as a connection or the alert destinations are still encrypted with the old one. (If the old key is still known, use [Rotating the encryption key](#rotating-the-encryption-key) instead.) To move to a new key:

1. Leave `SETTINGS_ENCRYPTION_KEY` empty in `.env` (and `SETTINGS_ENCRYPTION_KEY_PREVIOUS`, if it is set: a previous key without a current one is refused) and recreate the container (`docker compose up -d --force-recreate jira-freshservice-sync`). The service starts: rules whose connection cannot be read are skipped, and no failure alert is sent while the alert destinations cannot be read.
2. On the **Connections** tab, use **Replace configuration** on every connection marked **Configuration cannot be read**, entering all its fields and the secret again (confirm only if it is the site its synced records came from), or delete the ones no rule uses. See [Configuration](configuration.md#21-connections).
3. On the **Notifications** tab, click **Discard saved destinations**.
4. Put a new key in `.env` (and in the password manager) and recreate the container again. What was saved in steps 2 and 3 is stored in plaintext until this start encrypts it. Then add the alert destinations again.

If the start in step 4 fails, a connection or the alert destinations still hold a value encrypted with the old key: go back to step 1. The legacy `jira_config` / `fresh_config` rows of earlier versions are not checked at startup and do not block it. Backups written with the old key still need it: if it is found again, restore the backup with the old key in `SETTINGS_ENCRYPTION_KEY_PREVIOUS` next to the new one ([Restore procedure](#restore-procedure), step 4); otherwise, after restoring one, repeat this procedure.

### Database Size and VACUUM

`VACUUM` is not scheduled: SQLite reuses freed pages, so at steady retention the file stops growing, and the retention purge runs `wal_checkpoint(TRUNCATE)` after deleting rows. To actually shrink the file, stop the service and run a one-off `sqlite3 ./data/sync.db "VACUUM;"` (free disk space of about the database size is required).
