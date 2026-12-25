# Jira ⟷ Freshworks Sync Hub Setup Guide

A step-by-step guide to setting up synchronization between Jira and Freshworks (Freshservice or Freshdesk).

---

## Contents

1. [Architecture overview](#1-architecture-overview)
2. [Prerequisites](#2-prerequisites)
3. [Installation](#3-installation)
   - [Local development](#31-local-development)
   - [Docker production](#32-docker-production)
4. [Environment variables](#4-environment-variables)
5. [Dashboard setup](#5-dashboard-setup)
   - [Step 1 — Jira connection](#51-step-1--jira-connection)
   - [Step 2 — Freshworks connection](#52-step-2--freshworks-connection)
   - [Step 3 — Create an integration rule](#53-step-3--create-an-integration-rule)
   - [Step 4 — Configure notifications](#54-step-4--configure-notifications)
6. [Configure polling](#6-configure-polling)
7. [Integration wizard](#7-integration-wizard)
8. [Verify operation](#8-verify-operation)
9. [Security](#9-security)
10. [Maintenance and backups](#10-maintenance-and-backups)
11. [Troubleshooting](#11-troubleshooting)

---

## 1. Architecture overview

```
PollingService → Jira / Freshworks APIs → SQLite Queue → QueueWorker → SyncEngine
       ↓                                                               ↓
polling_state                                          Mappings, snapshots, audit logs
```

The service regularly reads changed records through the APIs and places their IDs in a durable queue. Progress is stored separately for each integration and direction. After downtime, polling continues from the last checkpoint. Inbound webhooks have been removed, so a public callback URL is not required. Outbound Slack, Teams, Discord and generic webhook notifications remain available.

---

## 2. Prerequisites

| Component | Requirement |
|---|---|
| **Node.js** | v22 LTS (the exact version in `.nvmrc` is 22.24.0) |
| **npm** | Included with Node.js |
| **System libraries** | `python3`, `make` and `g++` for compiling `better-sqlite3` |
| **Docker** (optional) | Docker Engine 20+ and Docker Compose v2+ |
| **Jira** | Cloud or Data Center with permissions to read and update the required records |
| **Freshworks** | Freshservice or Freshdesk with an API key |

---

## 3. Installation

### 3.1 Local development

```bash
# 1. Clone the repository
git clone <repo-url>
cd jira-freshservice-sync

# 2. Select the Node.js version from .nvmrc
nvm use

# 3. Install dependencies
npm install

# 4. Create the configuration file
cp .env.example .env
```

Edit `.env` and choose either a management token or the local development bypass.

```env
# For isolated local development, enable the bypass
HOST=127.0.0.1
ALLOW_INSECURE_LOCAL=true

# OR set a management token (recommended)
MANAGEMENT_API_TOKEN=your_api_token
```

Generate a strong token with the following command.

```bash
openssl rand -hex 32
```

Start the application.

```bash
# Build the dashboard CSS and browser code
npm run build:css
npm run build:web

# Start the development server with hot reload
npm run dev

# Optionally watch CSS and browser code changes in separate terminals
npm run dev:css
npm run dev:web
```

Open the dashboard at **http://localhost:3000**.

### 3.2 Docker production

```bash
# 1. Create the .env file
cp .env.example .env
```

Set a generated token in `.env`.

```env
MANAGEMENT_API_TOKEN=generated_token
```

> [!CAUTION]
> The server will not start without `MANAGEMENT_API_TOKEN` unless the isolated local development bypass is enabled.

```bash
# 2. Build and start (Docker Compose persists SQLite data in `./data/sync.db`)
APP_BUILD=$(git describe --tags --always --dirty) docker compose up -d --build

# 3. Check status
docker compose ps
docker compose logs -f jira-freshservice-sync
```

The service is available at **http://localhost:3000** (bound to `BIND_ADDRESS`, `127.0.0.1` by default).

> [!TIP]
> For a private VPS without HTTPS, keep `BIND_ADDRESS=127.0.0.1` and open the dashboard over an SSH tunnel (`ssh -L 3000:127.0.0.1:3000 user@your-vps` → `http://localhost:3000`). When deploying behind a TLS reverse proxy (such as Nginx, Caddy, or Traefik / Dokploy), set `TRUST_PROXY=true` (or the proxy CIDR) and forward `X-Forwarded-Proto: https` so `Secure` session cookies, `Origin` checks, and real-IP throttling work automatically. Provider callbacks are not used.

Other useful Docker commands follow.

```bash
# Recreate after changing .env
docker compose up -d --force-recreate

# Stop while retaining data in ./data
docker compose down

# Open a shell in the container
docker compose exec jira-freshservice-sync sh
```

---

## 4. Environment variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | Server TCP port |
| `HOST` | `0.0.0.0` | Network interface, with `0.0.0.0` binding all interfaces |
| `BIND_ADDRESS` | `127.0.0.1` | Docker Compose only: host interface on which the container port is published (`0.0.0.0` only behind a firewall or TLS reverse proxy) |
| `DB_PATH` | `./data/sync.db` | SQLite database path (`/app/data/sync.db` inside Docker) |
| `LOG_LEVEL` | `info` | Logging level, one of `trace`, `debug`, `info`, `warn`, `error` or `fatal` |
| `NODE_ENV` | — | `production` enables JSON logs without colors |
| `MANAGEMENT_API_TOKEN` | Required unless using the local bypass | Management secret for `/login` dashboard sessions and `Authorization: Bearer` API requests |
| `SESSION_TTL_HOURS` | `24` | Dashboard `HttpOnly` session cookie lifetime in hours (`1`–`168`) |
| `QUEUE_CONCURRENCY` | `3` | How many queue jobs run at once (`1`–`10`). The jobs share each Jira or Freshworks site's rate limit, and each attachment transfer can hold up to 25 MB in memory, so lower it for low rate-limit plans (Jira Cloud Free, trial Freshworks plans) or small containers; `1` runs one job at a time |
| `SETTINGS_ENCRYPTION_KEY` | Optional, recommended | A long random string such as one generated with `openssl rand -base64 48`. It encrypts stored Jira and Freshworks connection credentials in `connections.config` and notification configuration. Existing credentials are encrypted on the next startup. With a wrong key, the service cannot start; to change the key, use `SETTINGS_ENCRYPTION_KEY_PREVIOUS` below. If the key is lost, start without it, replace the connections that cannot be read on **Connections** and discard the alert destinations on **Notifications**, then start with a new key (see [Deployment](deployment.md#lost-encryption-key)). Keep a copy separate from database backups. |
| `SETTINGS_ENCRYPTION_KEY_PREVIOUS` | — | Key rotation only. Put the new key in `SETTINGS_ENCRYPTION_KEY` and the old one here, then restart (with Docker Compose, `docker compose up -d --force-recreate`). At that start the stored credentials are re-encrypted with the new key and the log reports `Encryption key rotation complete`; remove the variable afterwards. Without `SETTINGS_ENCRYPTION_KEY`, the service cannot start. See [Deployment](deployment.md#rotating-the-encryption-key). |
| `ALLOW_INSECURE_LOCAL` | `false` | Allows operation without a token or login only on `127.0.0.1`, `::1`, or `localhost` (development only) |
| `ALLOW_CUSTOM_PROVIDER_HOSTS` | `false` | Set to `true` to allow Jira Data Center or other self-hosted/internal provider and webhook hosts |
| `TRUST_PROXY` | — | Reverse proxy IP/CIDR list (comma-separated) or `true` when reachable only through a proxy, so failed-auth throttling sees real client IPs from `X-Forwarded-For` and HTTPS `Secure` cookies / `Origin` checks honor `X-Forwarded-Proto` |
| `RETENTION_COMPLETED_JOBS_HOURS` | `24` | Hours to retain `COMPLETED` queue jobs |
| `RETENTION_FAILED_JOBS_DAYS` | `30` | Days to retain `FAILED` queue jobs and resolved `creation_intents` |
| `RETENTION_LOGS_DAYS` | `30` | Days to retain `sync_logs` and the item lists of finished migrations (overridden by a log retention value saved in the dashboard) |
| `TRACE_RETENTION_HOURS` | `24` | Hours to retain debug traces (overridden by the Debug trace retention values saved in the dashboard) |
| `TRACE_FAILED_RETENTION_DAYS` | `7` | Days to retain the debug traces of failed executions |
| `TRACE_MAX_MB` | `1024` | Size cap of the debug trace file `sync.traces.db`; the oldest traces are evicted above it |

> [!WARNING]
> Configure Jira and Freshworks connections and notification credentials through the dashboard or API. The `JIRA_*`, `FRESH_*` and `ALERT_*` environment variables are ignored.

---

## 5. Dashboard setup

Open the dashboard in a browser. Unless the local bypass is enabled, you will be redirected to `/login` to sign in with your `MANAGEMENT_API_TOKEN` (stored in a server-backed `HttpOnly` session cookie for `SESSION_TTL_HOURS`).

Jira and Freshworks credentials are stored as named **connections** on the **Connections** tab. You can create several connections of each type, for example two Jira sites and both Freshservice and Freshdesk. Each integration selects one Jira connection and one Freshworks connection. Create the connections before the integration.

> [!NOTE]
> Earlier versions had a single Jira and Freshworks configuration pair in **Settings**. Those legacy settings are not read or migrated after an upgrade. The `jira_config` and `fresh_config` database rows are kept, and startup never fails because of them, whatever key they were encrypted with. Create connections again and assign them to existing integrations. Until then, polling skips those integrations and **Settings → Scheduled Sync** shows `No Jira/Freshworks connection assigned`.

### 5.1 Step 1 — Jira connection

Go to **Connections** → **Jira** → **Add**.

| Field | Value | Example |
|---|---|---|
| **Name** | A name for the connection | `Company Jira` |
| **Base URL** | Your Jira URL | `https://company.atlassian.net` for Cloud or `https://jira.company.com` for Data Center |
| **Email** | Service account email | `jira-sync-bot@company.com` |
| **API Token** | Jira API token | Generate one at [Atlassian API tokens](https://id.atlassian.com/manage-profile/security/api-tokens) |
| **Service Account ID** | Bot Atlassian account ID | Automatically detected when saved |

You can also create a connection through the API.

```bash
curl -X POST http://localhost:3000/api/connections \
  -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "type": "jira",
    "name": "Company Jira",
    "config": {
      "baseUrl": "https://company.atlassian.net",
      "email": "jira-sync-bot@company.com",
      "apiToken": "ATATT3xFfGF0..."
    }
  }'
```

> [!IMPORTANT]
> The **Service Account ID** identifies the bot account for loop prevention. If omitted, it is detected from the profile. It is stored in the connection, so each Jira site has its own bot identity.

When you save, the system verifies the connection with Jira API `/rest/api/3/myself`. A failed verification prevents saving. **Test**, or `POST /api/connections/<id>/test`, verifies saved credentials again. Leave the token field empty during editing to keep the current token. A connection used by an integration cannot be deleted and returns `409`. A connection whose stored configuration cannot be read is marked **Configuration cannot be read** and has no **Test**: use **Replace configuration** and enter every field again, the token or key included (see [Troubleshooting](#11-troubleshooting)). The integration wizard shows it as `<name> (cannot be read)` and does not let you select it.

### 5.2 Step 2 — Freshworks connection

Go to **Connections** → **Freshworks** → **Add**.

| Field | Value | Example |
|---|---|---|
| **Name** | A name for the connection | `Company Freshservice` |
| **Platform** | `freshservice` or `freshdesk` | `freshservice` |
| **Domain** | Your Freshworks domain | `company.freshservice.com` |
| **API Key** | Agent API key | Find it under **Profile** → **API Key** |
| **Service Agent ID** | Numeric bot agent ID used as requester for tickets created from Jira when no requester is mapped | Automatically detected when saved |
| **Time zone of dates** | Time zone in the profiles of the agents who pick dates ([details](configuration.md#time-zone-of-dates)). Set it when a rule maps dates; empty is UTC | `Europe/Copenhagen` |

> On Freshservice, the API agent needs an account-level admin role to read agents and requesters. Without it, comments copied to Jira are headed `Freshworks User` instead of the author's name; everything else syncs as usual, and the debug trace names the refused lookup (HTTP 403). To leave the name out instead, remove `{{author}}` from the rule's comment header template ([details](configuration.md#comment-headers-commentheadertemplates)). Freshdesk needs no extra role.

You can also create a connection through the API.

```bash
curl -X POST http://localhost:3000/api/connections \
  -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "type": "fresh",
    "name": "Company Freshservice",
    "config": {
      "platform": "freshservice",
      "domain": "company.freshservice.com",
      "apiKey": "f8a7d90e6b5c4a3b2a1"
    }
  }'
```

### 5.3 Step 3 — Create an integration rule

After creating both connections, click **Sync rules → New rule**. The six-step wizard is described in [section 7](#7-integration-wizard). Select **Jira connection** and **Freshworks connection** in the first step. Project, type, status and field lists load from the selected connections. An enabled integration cannot be saved without both connections.

When using the API, pass `jiraConnectionId` and `freshConnectionId` from `GET /api/connections` to `POST /api/integrations`. Once records are linked, the integration's connections cannot be changed and the API returns `409`. Record identity is scoped to a connection, so `ABC-1` on different Jira sites identifies different issues and ticket `#5` in Freshservice and Freshdesk identifies different tickets.

### 5.4 Step 4 — Configure notifications

Go to **Notifications** and click **Add destination**. Enter a name, channel, webhook URL (or, for Opsgenie, API key and region), enabled state and error filter. After saving, the notification appears in the list. Each entry can be edited, deleted or tested. When editing, leaving the URL or API key blank keeps the saved value only if the channel stays the same. If you change channels, enter the new channel's webhook URL or Opsgenie API key.

An existing configuration with a saved webhook is automatically migrated to one entry. You can create several entries, including multiple entries for one provider. All enabled entries that match a failure (error filter and routing, below) receive notifications independently. Jira and Freshworks connections are configured on **Connections**, while polling status remains in **Settings**.

Routing decides which failures an entry receives. In the editor, under **Sync rules**, tick the rules whose failures the entry should receive. With no rule ticked it receives the failures of every sync rule; the line under the checkboxes says which case applies (`No rule ticked: failures of every sync rule are sent` or `Only failures of the 2 ticked rules are sent`). **System alerts (server crash, failed database backup)** is ticked by default and covers the alerts that belong to no sync rule; untick it for an entry that should receive rule failures only. The editor has no setting for an entry that receives only system alerts, because no ticked rule means every rule. In the list, each entry shows its routing, for example `Every sync rule · system alerts` or `2 sync rules · no system alerts`.

Deleting a sync rule does not change the entries that had it ticked. The rule stays in the editor as a ticked **Deleted rule** box until you untick it, and an entry whose ticked rules were all deleted shows `No existing sync rule (its rules were deleted)` and receives no rule failures. Rules created by importing an export have new IDs, so tick them again.

For **Generic HTTP webhook (JSON POST)** the editor also has **Signing secret (optional)**: 16 to 256 printable ASCII characters without spaces. With a secret, every request to the webhook, test alerts included, carries the headers `X-SyncHub-Timestamp` (Unix time in seconds) and `X-SyncHub-Signature` (`sha256=` and the lowercase hex HMAC-SHA256, keyed with the secret, of the timestamp, a dot and the raw request body). The receiver computes the same value over the raw body bytes, compares it in constant time, and rejects timestamps older than about five minutes. The secret is never shown again: the list marks the entry `signed`, and when editing, an empty field keeps the saved secret. A saved secret can be replaced but not removed; to stop signing, add the entry again without one. Changing the channel drops the secret.

If the saved entries cannot be read (for example, they were saved encrypted and the service now runs without `SETTINGS_ENCRYPTION_KEY`), no failure alert is sent. **Notifications** then shows `Alert destinations cannot be read, so no failure alert is sent: …` with **Discard saved destinations**, and adding an entry is disabled until they are discarded; the health status and the Inbox report it as well. Start the service with the key they were saved with, or discard them and add them again.

**Slack**

```bash
curl -X POST http://localhost:3000/api/notifications \
  -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Operations Slack",
    "enabled": true,
    "channel": "SLACK",
    "webhookUrl": "https://hooks.slack.com/services/T.../B.../xxx",
    "notifyOnFailure": true,
    "notifyOnPermanentFailOnly": true
  }'
```

**Microsoft Teams (Workflows)**

In Teams, add the "Send webhook alerts to a channel" workflow to the channel, copy its URL and select **Microsoft Teams (Workflows)** on **Notifications**. Or use the API:

```bash
curl -X POST http://localhost:3000/api/notifications \
  -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Operations Teams",
    "enabled": true,
    "channel": "TEAMS_WORKFLOW",
    "webhookUrl": "https://prod-00.westeurope.logic.azure.com:443/workflows/...",
    "notifyOnFailure": true
  }'
```

**Microsoft Teams (Office 365 Connector, deprecated)**

Microsoft is retiring Office 365 Connectors. Existing `TEAMS` destinations keep working; use Workflows above for new ones. A connector URL does not work as a workflow URL, so create a new destination instead of editing the URL.

```bash
curl -X POST http://localhost:3000/api/notifications \
  -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Operations Teams",
    "enabled": true,
    "channel": "TEAMS",
    "webhookUrl": "https://outlook.office.com/webhook/...",
    "notifyOnFailure": true
  }'
```

**Discord**

Copy the incoming webhook URL for the Discord channel, select **Discord** on **Notifications** and save. You can also use the API.

```bash
curl -X POST http://localhost:3000/api/notifications \
  -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Operations Discord",
    "enabled": true,
    "channel": "DISCORD",
    "webhookUrl": "https://discord.com/api/webhooks/WEBHOOK_ID/WEBHOOK_TOKEN",
    "notifyOnFailure": true,
    "notifyOnPermanentFailOnly": true
  }'
```

**Opsgenie / Jira Service Management Operations**

Create an "API" integration in Opsgenie (or in Jira Service Management Operations), copy its API key, select **Opsgenie** on **Notifications**, choose the region (`US`, `EU`, or `JSM` for Jira Service Management Operations) and save. Repeats of one failure on one record update a single open Opsgenie alert. The test button opens a real alert that you close in Opsgenie.

```bash
curl -X POST http://localhost:3000/api/notifications \
  -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Operations Opsgenie",
    "enabled": true,
    "channel": "OPSGENIE",
    "apiKey": "11111111-2222-3333-4444-555555555555",
    "opsgenieRegion": "US",
    "notifyOnFailure": true,
    "notifyOnPermanentFailOnly": true
  }'
```

**Generic HTTP webhook**

The routing and the signing secret are also set through the API: `integrationIds` holds rule `id` values from `GET /api/integrations` (omitted or empty means every rule), `includeSystemAlerts` defaults to `true`, and `signingSecret` is accepted for `GENERIC_WEBHOOK` only. Responses never contain the secret, only `signingSecretConfigured`.

```bash
curl -X POST http://localhost:3000/api/notifications \
  -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Service desk webhook",
    "enabled": true,
    "channel": "GENERIC_WEBHOOK",
    "webhookUrl": "https://alerts.example.com/sync-hub",
    "signingSecret": "replace-with-a-long-random-secret",
    "integrationIds": ["RULE_ID"],
    "includeSystemAlerts": false,
    "notifyOnFailure": true,
    "notifyOnPermanentFailOnly": true
  }'
```

To test an entry, use its test button or its `id` from the creation response or `GET /api/notifications`.

```bash
curl -X POST "http://localhost:3000/api/notifications/$NOTIFICATION_ID/test" \
  -H "Authorization: Bearer $MANAGEMENT_API_TOKEN"
```

> [!NOTE]
> Duplicate suppression for two minutes and a limit of 10 notifications per 10 minutes apply separately to each entry; a failure that an entry's routing excludes does not count toward them. The older `/api/settings/notifications` and `/api/notifications/test` endpoints remain compatible with the first configuration. Use `/api/notifications` to manage all entries.

---

## 6. Configure polling

Enable the integration after creating and selecting both connections. In the first wizard step, choose **Check for changes every** from the list. The default is 2 minutes and the range is 30 seconds to 24 hours. The operating schedule (hours, working days and holidays) uses the rule's time zone, UTC unless you choose another, and follows daylight saving time on its own.

The first run checks roughly the last five minutes. Use Bulk Migration for older unlinked tickets. Subsequent cycles use the SQLite checkpoint and pick up changes after downtime. A page read error does not advance progress.

Linked records are also re-checked on a timer set under **Re-check linked tickets** in the integration: active tickets every 15 minutes by default (or **Every check**), closed tickets (Freshworks Resolved/Closed, or a custom status ticked under **Custom statuses counted as closed** in the Status matrix, and Jira Done) every 24 hours by default. Either group can be switched off. View progress and read errors under **Settings → Scheduled Sync** or with an authorized `GET /api/polling/status` request.

Jira and Freshworks webhooks and a public callback URL are no longer needed. The old `/api/webhooks/*` routes return 404. See [Scheduled Synchronization](polling.md) for details.

---

## 7. Integration wizard

Click **Sync rules → New rule** to open the six-step wizard.

### Step 1 — General settings and direction

| Field | Description |
|---|---|
| **Name** | Automatically set to `{ProjectKey} ⟷ Freshworks` |
| **Jira connection / Freshworks connection** | Connections used by the rule. Both are required for an enabled rule and are created on **Connections**. |
| **Jira Project** | Available projects from the selected Jira connection |
| **Jira Issue Type** | Issue type such as Task, Bug or Story |
| **Fresh Ticket Type** | Freshworks ticket type |
| **Department / Group** | Freshworks department (Freshservice) and group |
| **Freshservice Workspace** | Freshservice only: the one workspace this rule reads and creates tickets in. Left empty, the rule reads the primary workspace only; use one rule per workspace. The group and ticket type lists follow the chosen workspace. The API agent needs a role in that workspace: otherwise the group list stays empty, the ticket type list offers only Incident and Service Request, and polling fails with HTTP 403 |
| **Company / Product** | Freshdesk only: take new tickets of this company or product only |
| **Sync direction** | `↔ Bidirectional`, `→ Jira→Fresh` or `← Fresh→Jira` |
| **Conflict resolution** | `LAST_WINS`, `JIRA_WINS` or `FRESH_WINS` |
| **Schedule** | Time zone (UTC by default), working days, holidays and operating hours; the preview shows the local time and whether the rule is active now or paused until when |

### Step 2 — Features and subtasks

Use the toggles to configure the following features.

- **Comments** synchronize comments.
- **Internal notes** synchronize private agent notes.
- **Attachments** synchronize files and can be restricted to public attachments.
- **Inline images** transfer images embedded in text.
- **Pairing comments** add `[###jira-sync-hub:...]` link markers.
- **Subtasks** synchronize Jira subtasks.
- **Remote Links** add cross-links between systems.
- Custom fields can store the record ID from the other system.

### Step 3 — Trigger filters

Trigger filters determine which tickets to synchronize. Examples include the following.

| Jira filters | Freshworks filters |
|---|---|
| Labels containing `freshservice-integration` | Tags or category |
| Status equal to `Open` | Ticket type |
| Priority, reporter and other fields | Priority, agent and other fields |

Each filter has a scope. `ALL` applies to all records, `NEW` only to new records and `SYNCED` only to already linked records.

### Step 4 — Status matrix

Map statuses between systems. For example, the following values may be used if they match your configuration.

| Jira Status | ↔ | Fresh Status |
|---|---|---|
| To Do | → | `2` (Open) |
| In Progress | → | `3` (Pending) |
| Done | → | `4` (Resolved) |
| Closed | → | `5` (Closed) |

One status can be marked **Creation Default** for new records. The Freshworks list shows the statuses of the selected connection, custom ones included; **+ Custom** accepts a status code. Each row has a direction (both ways, Freshworks → Jira only, Jira → Freshworks only); a Freshworks → Jira only row cannot be the creation default.

Below the matrix, optional blocks:

- **Custom statuses counted as closed (linked sweep)**: custom Freshworks statuses whose pairs are re-checked on the closed-ticket schedule.
- **Jira transition fields**: fields the Jira transition into a status needs on its screen (for example `resolution` = `Done` for *Done*).
- **Jira transition paths**: intermediate statuses for a Jira workflow without a direct transition (for example *Done* through *In Progress*).

See [Configuration §3.5](configuration.md#35-status-mappings-statusmappings).

### Step 5 — Priority matrix

| Jira Priority | ↔ | Fresh Priority |
|---|---|---|
| Lowest / Low | → | `1` (Low) |
| Medium | → | `2` (Medium) |
| High | → | `3` (High) |
| Highest / Critical | → | `4` (Urgent) |

### Step 6 — Field mapping

Configure fields to synchronize. For example, a rule might use these mappings.

| Jira Field | ↔ | Fresh Field | Direction |
|---|---|---|---|
| `summary` | ↔ | `subject` | Bidirectional |
| `description` | ↔ | `description` | Bidirectional |
| `custom_field_10001` | → | `custom_fields.department` | Jira→Fresh |

Each mapping can specify direction, `syncOnCreate`, `syncOnUpdate`, `defaultValueOnCreate` and a **Value Mapping** table. Conversion follows field-specific logic and `valueMapping`.

> [!NOTE]
> To edit through the API, send the complete rule with its existing `id` to `POST /api/integrations`. Many omitted fields revert to defaults or are cleared. Omitted `jiraTransitionFields`, `jiraTransitionPaths`, `freshClosedStatuses`, `titleTemplates`, `commentHeaderTemplates` and `labelTagFilter` keep their saved values. Send `null` to clear `titleTemplates`, `commentHeaderTemplates` or `labelTagFilter`. See the [API reference](api-reference.md#post-apiintegrations) for field-specific behavior.

---

## 8. Verify operation

### Health check without authentication

```bash
curl http://localhost:3000/api/health
# → { "status": "ok", "uptime": 123.45, "timestamp": "..." }
```

### Check connections

```bash
# List connections and integrations that use them. Secrets are not returned.
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" \
  http://localhost:3000/api/connections
# → { "connections": [ { "id": "...", "name": "Company Jira", "type": "jira", "config": { "baseUrl": "...", "email": "...", "serviceAccountId": "..." }, "usedBy": [...] }, ... ] }

# Test one connection's saved credentials again
curl -X POST -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" \
  http://localhost:3000/api/connections/<connection-id>/test
# → { "success": true, "user": { ... } }   (Freshworks returns "agent")
```

### Test manual synchronization

Open **Manual sync** from the page header. Choose the sandbox rule, select the source and enter the Jira key or Freshworks ticket ID for the source record. Choosing **Run sync** queues a real sync. To inspect proposed changes first, open **Sync rules** and use **Preview** on the rule.

You can also queue a sync through the API.

```bash
curl -X POST http://localhost:3000/api/sync/manual \
  -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "jiraKey": "ITSM-104" }'
```

If more than one enabled integration could match, add `"integrationId": "<rule-id>"`. Record identity is scoped to a connection, so the integration must be specified.

The dashboard offers the same action per linked pair: open the **Synced issues** tab (or click the **Synced issues** card), expand a pair and use its push button. The page also shows each pair's state and any unfinished steps, and its **Needs attention** filter lists the pairs that need an operator. This filter is not the **Inbox** tab: the Inbox collects what needs an operator decision across all integrations (failed queue jobs, polling errors, uncertain creations, pairs in review or with a missing record), but not unfinished steps recorded only in a pair's metadata, which only the **Needs attention** filter shows.

### Statistics

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" \
  http://localhost:3000/api/stats
# → { syncLinksCount, queuePendingCount, queueFailedCount, ... }
```

### Audit logs

```bash
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" \
  "http://localhost:3000/api/logs?limit=10"
```

### Migration dry run

Preview a bulk migration without making changes.

```bash
curl -X POST http://localhost:3000/api/migration/dry-run \
  -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "integrationId": "<rule-id>", "direction": "JIRA_TO_FRESH" }'
```

---

## 9. Security

| Mechanism | Details |
|---|---|
| **Management token** | `MANAGEMENT_API_TOKEN` protects the management API. The health check remains public. |
| **Timing-safe comparison** | `crypto.timingSafeEqual()` protects against timing attacks. |
| **Credentials** | Connection `apiToken` and `apiKey` values are not returned by the API. `connections.config` and the alert destinations are encrypted in the database when `SETTINGS_ENCRYPTION_KEY` is set; values saved without the key are encrypted at the next start with it. A generic webhook's signing secret is stored with its destination and is never returned. To change the key, start once with the new key in `SETTINGS_ENCRYPTION_KEY` and the old one in `SETTINGS_ENCRYPTION_KEY_PREVIOUS`: that start re-encrypts the stored credentials with the new key (see [Deployment](deployment.md#rotating-the-encryption-key)). |
| **Dashboard sessions** | `POST /api/login` issues an `HttpOnly`, `SameSite=Strict` session cookie (`sync_hub_session`, `Secure` over HTTPS) backed by SHA-256 hashes in SQLite for `SESSION_TTL_HOURS` (default 24h); `POST /api/logout` revokes it. |
| **HTTPS** | Use a reverse proxy for TLS in production. |
| **Non-root container** | Docker runs as `node` with UID 1000. |
| **Development bypass** | `ALLOW_INSECURE_LOCAL=true` works only with `127.0.0.1` or `localhost`. |
| **Upload limit** | The maximum file download size is 25 MiB, in both directions. A larger file is not copied, and neither is a file that Jira or Freshworks refuses for its size (Freshservice accepts up to 40 MB and Freshdesk up to 25 MB on the tested account, 20 MB in its documentation, of files per note). Activity logs show one `SKIPPED` entry (action `SYNC_ATTACHMENTS`, or `SYNC_COMMENTS` for an image of a comment) that names the file, and the sync does not fail or try that file again. A refused comment image stays as an `[Image: filename]` placeholder in the note, and the text is delivered. A Freshworks image over the limit is replaced with `[Image omitted]` in Jira. |

---

## 10. Maintenance and backups

### Database backup

The service backs up its database automatically (default: every 24 hours, keeping the newest 7) to `./data/backups/`. Configure it, create a backup on demand or download one in **Settings → Database backup** (downloads need `SETTINGS_ENCRYPTION_KEY`).

- **Off-site copies:** start the rclone sidecar (`docker compose --profile offsite up -d`) to copy backups to Google Drive or OneDrive. See [Deployment](deployment.md#off-site-copies-with-rclone).
- **Restore:** a manual procedure; read the duplicate warning first. See [Deployment](deployment.md#restore-procedure).
- **Encryption key:** keep `SETTINGS_ENCRYPTION_KEY` backed up separately; a backup is unreadable for credentials without it. If the key is lost, see [Deployment](deployment.md#lost-encryption-key). After a key rotation, the backups made before it still hold the credentials under the old key: restoring one needs the old key in `SETTINGS_ENCRYPTION_KEY_PREVIOUS`. If the old key was compromised, delete those backups, off-site copies included, and replace the Jira, Freshworks and alert credentials themselves. See [Deployment](deployment.md#rotating-the-encryption-key).

Manual hot backup from the host:

```bash
sqlite3 ./data/sync.db ".backup ./data/manual-backup-$(date +%Y%m%d%H%M%S).db"
```

> [!WARNING]
> SQLite creates `sync.db-wal` and `sync.db-shm` companion files. Do not delete them while the server is running.

### Updates

```bash
# Docker
git pull
docker compose up -d --build --force-recreate

# Native installation
git pull
npm ci
npm run build
npm start
```

### Tests and verification

```bash
# Full test suite including the build and verification suites
npm test

# Individual node:test verification suites
npx tsx --test src/tests/externalImportVerification.test.ts      # External configuration importer
npx tsx --test src/tests/advancedFeaturesVerification.test.ts    # Synchronization features
npx tsx --test src/tests/resilienceVerification.test.ts          # Error handling
```

---

## 11. Troubleshooting

### Server does not start

| Problem | Solution |
|---|---|
| `Set MANAGEMENT_API_TOKEN before starting the service` | Set a token in `.env` or enable `ALLOW_INSECURE_LOCAL=true` for localhost. |
| `ALLOW_INSECURE_LOCAL rejected` | Use `HOST=127.0.0.1` or `HOST=localhost`. |
| `better-sqlite3` does not compile | Install `python3`, `make` and `g++`. |
| Port is in use | Change `PORT` in `.env`. |
| `Stored credentials could not be decrypted; check SETTINGS_ENCRYPTION_KEY` | The key is not the one the connections or alert destinations were saved with. Start with the original key. To change the key, keep the new one and put the original in `SETTINGS_ENCRYPTION_KEY_PREVIOUS` (see [Deployment](deployment.md#rotating-the-encryption-key)); with Docker Compose, recreate the container (`docker compose up -d --force-recreate`), because a plain `docker compose restart` keeps the old environment. If the original key is lost, follow [Deployment](deployment.md#lost-encryption-key). |
| `Stored credentials could not be decrypted; check SETTINGS_ENCRYPTION_KEY and SETTINGS_ENCRYPTION_KEY_PREVIOUS` | Neither key is the one a connection or the alert destinations were saved with. Nothing was changed. Correct `SETTINGS_ENCRYPTION_KEY_PREVIOUS` to the key they were saved with and start again. If that key is lost, follow [Deployment](deployment.md#lost-encryption-key). |
| `SETTINGS_ENCRYPTION_KEY_PREVIOUS is set without SETTINGS_ENCRYPTION_KEY; set the new key in SETTINGS_ENCRYPTION_KEY, or remove both` | A previous key needs a current one. Set the new key in `SETTINGS_ENCRYPTION_KEY`, or leave both variables empty to start without a key. |

### Synchronization does not work

| Problem | Solution |
|---|---|
| Polling does not find changes | Check connections, direction, filters, the operating schedule (time zone, working days, holidays, hours) and the latest error in Scheduled Sync. |
| `No Jira/Freshworks connection assigned` in Scheduled Sync | Create connections on **Connections** and select them in the rule. This can occur with integrations created before connections were introduced. |
| `… connection "…" (…) cannot be read: SETTINGS_ENCRYPTION_KEY is required …` in Scheduled Sync or the Inbox | The connection was saved encrypted and the service now runs without the key. Start the service again with the `SETTINGS_ENCRYPTION_KEY` the credentials were saved with. This normally stops every rule: every start with the key encrypts all stored connections, so only connections saved after the key was removed still work. If the key is lost, use **Replace configuration** on **Connections** and enter the connection again (see [Deployment](deployment.md#lost-encryption-key)). |
| `… connection "…" (…) cannot be read: its stored configuration is not valid …` | The stored connection is damaged. Use **Replace configuration** on **Connections** and enter the connection again, or restore the database from a backup (see [Deployment](deployment.md#restore-procedure)). Other rules keep running meanwhile. |
| `Alert destinations cannot be read, so no failure alert is sent: …` in the health status, the Inbox or **Notifications** | No failure alert is sent. If the message names `SETTINGS_ENCRYPTION_KEY`, start the service with the key the destinations were saved with. Otherwise, or if the key is lost, click **Discard saved destinations** on **Notifications** and add the destinations again. |
| `Rule "…" (…) has invalid configuration` in the health status or the Inbox | The rule's stored configuration cannot be parsed, so polling and sync skip it. Restore the database from a backup to keep its synced pairs, or delete the rule on the **Sync rules** tab (its pairs are forgotten). |
| `409` when changing an integration's connections or deleting a connection | Integration connections cannot be changed while links, running work or open creation intents exist. A connection in use cannot be deleted. Resolve the blocking state before changing it. |
| Synchronization loop | Check Jira `serviceAccountId` and Freshworks `serviceAgentId` for the service accounts used for loop prevention. |
| Ticket does not synchronize | Check trigger filters, synchronization direction and whether the rule is enabled. |
| Jira or Freshworks returns 401 | Check the API token or API key and its expiry. A Jira scoped API token (always the case for an Atlassian service account) works only with **Scoped API token / service account** ticked on the connection. |

### View logs

```bash
# Docker
docker compose logs -f jira-freshservice-sync

# Local development uses pino-pretty automatically
npm run dev

# Last 50 database entries through the API
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" \
  "http://localhost:3000/api/logs?limit=50"
```

### Retry failed jobs

```bash
# Inspect the queue. Status can be failed, pending, processing or completed.
# Limit is 1..200 and offset is supported.
curl -H "Authorization: Bearer $MANAGEMENT_API_TOKEN" \
  "http://localhost:3000/api/queue?status=failed"

# Retry all failed jobs
curl -X POST http://localhost:3000/api/queue/retry-all \
  -H "Authorization: Bearer $MANAGEMENT_API_TOKEN"

# Retry one job
curl -X POST http://localhost:3000/api/queue/<jobId>/retry \
  -H "Authorization: Bearer $MANAGEMENT_API_TOKEN"
```

A retry resets the attempt count and schedules the job immediately. If a job for that record is already `PENDING`, the failed job is unchanged and counted as `skipped`. The response is `{ "requeued": N, "skipped": M }`. The same action is available in the dashboard under **Queue** under **Failed**.

---

## Quick start

```bash
# 1. Clone and install
git clone <repo> && cd jira-freshservice-sync
cp .env.example .env

# 2. Set the management token in .env
echo "MANAGEMENT_API_TOKEN=$(openssl rand -hex 32)" >> .env

# 3. Start with Docker
mkdir -p data && sudo chown 1000:1000 data
APP_BUILD=$(git describe --tags --always --dirty) docker compose up -d --build

# 4. Open the dashboard
open http://localhost:3000

# 5. Under Connections, add Jira and Freshworks connections
# 6. Create a rule under Sync rules → New rule and select those connections
# 7. Enable the rule and configure the polling interval as described in section 6
# 8. Verify by creating a Jira issue and checking for it in Freshworks
```

---

> Document created 2026-11-09 | Version 1.0
