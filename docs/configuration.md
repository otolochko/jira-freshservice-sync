# Configuration Guide

This document provides a comprehensive reference for configuring the **Jira ⟷ Freshworks (Freshservice & Freshdesk)** bidirectional synchronization engine.

Configuration is architected into two tiers:
1. **Infrastructure & Runtime Environment Variables**: Defined in `.env` or system environment variables for low-level server startup ([`src/server.ts`](../src/server.ts)).
2. **Dynamic Application Settings & Integration Rules**: Persisted in SQLite tables ([`src/db/database.ts`](../src/db/database.ts)) and configured via the web UI or REST API without requiring application restarts.

---

## 1. Environment Variables

Runtime infrastructure parameters are loaded at process startup using `dotenv` in [`src/server.ts`](../src/server.ts).

| Variable Name | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `PORT` | Number | `3000` | The TCP port the Fastify HTTP server listens on. |
| `HOST` | String | `0.0.0.0` | The network interface IP to bind to (`0.0.0.0` binds to all IPv4 interfaces). |
| `BIND_ADDRESS` | String | `127.0.0.1` | Docker Compose only: host interface the container port is published on (`0.0.0.0` only behind a firewall or TLS proxy on another host). |
| `DB_PATH` | String | `./data/sync.db` | Filesystem path to the SQLite database file. Automatically creates parent directories. |
| `LOG_LEVEL` | String | `info` | Minimum log level for Pino logger (`trace`, `debug`, `info`, `warn`, `error`, `fatal`). |
| `NODE_ENV` | String | Unset | Only `production` disables pretty logging; other values use `pino-pretty`. |
| `MANAGEMENT_API_TOKEN` | String | None | Required management secret for dashboard login and `Authorization: Bearer` API requests except `GET /api/health`. |
| `SESSION_TTL_HOURS` | Number | `24` | Lifetime of dashboard `HttpOnly` session cookies in hours (`1`–`168`). Invalid or non-positive values fall back to `24`. |
| `QUEUE_CONCURRENCY` | Number | `3` | Queue jobs run at once (`1`–`10`). A value that is not a positive number uses `3`; fractions are rounded down and values above `10` use `10`. The running jobs share each site's provider rate limit (the clients pace themselves per site, so each job on a throttled site takes longer) and each attachment transfer buffers up to 25 MB in memory, so lower it for low rate-limit plans or small containers; `1` restores one job at a time. See [Project Pitfalls §35](project-pitfalls.md). |
| `SETTINGS_ENCRYPTION_KEY` | String | Unset | Optional but recommended. Any long random string (e.g. `openssl rand -base64 48`); encrypts the connection credentials (`connections.config`) and the `notification_config` setting at rest. See section 2. |
| `SETTINGS_ENCRYPTION_KEY_PREVIOUS` | String | Unset | Key rotation only: the old key, while `SETTINGS_ENCRYPTION_KEY` holds the new one. At that start the stored credentials that the old key decrypts are re-encrypted with the new key; remove the variable afterwards. An empty value counts as unset. Setting it without `SETTINGS_ENCRYPTION_KEY` makes the service refuse to start. See **Rotating the key** in section 2. |
| `TRUST_PROXY` | String | Unset | Set only behind a reverse proxy or tunnel: the proxy's IP/CIDR as seen by the service (comma-separated), or `true` if the port is reachable only through the proxy. Makes the failed-login limiter use the real client address from `X-Forwarded-For` and lets HTTPS `Secure` cookies and `Origin` checks honor `X-Forwarded-Proto` / `X-Forwarded-Host`. |
| `RETENTION_COMPLETED_JOBS_HOURS` | Number | `24` | Age after which COMPLETED queue jobs are purged. Invalid or non-positive values use the default. |
| `RETENTION_FAILED_JOBS_DAYS` | Number | `30` | Age after which FAILED queue jobs are purged. |
| `RETENTION_LOGS_DAYS` | Number | `30` | Age after which `sync_logs` rows and the item lists of finished migrations are purged. A value saved in the dashboard (`retention_config`) takes precedence. |
| `TRACE_RETENTION_HOURS` | Number | `24` | Hours to keep [debug traces](sync-engine.md#19-debug-traces), 1-168. A value saved in the dashboard (`trace_retention`) takes precedence; an out-of-range value is ignored. |
| `TRACE_FAILED_RETENTION_DAYS` | Number | `7` | Days to keep the traces of failed executions, 1-30 (never shorter than `TRACE_RETENTION_HOURS`). Same precedence. |
| `TRACE_MAX_MB` | Number | `1024` | Size cap of the trace file in MB, 100-102400. Same precedence. |
| `RCLONE_REMOTE` | String | Unset | Compose-only, used by the optional `backup-offsite` service (`--profile offsite`): rclone destination such as `gdrive:sync-hub-backups`. Required when the profile is started. |
| `RCLONE_INTERVAL` | Number | `3600` | Compose-only: seconds between off-site copy runs. |
| `RCLONE_KEEP_DAYS` | Number | `30` | Compose-only: remote `sync-*.db` copies older than this many days are deleted. |
| `ALLOW_CUSTOM_PROVIDER_HOSTS` | Boolean | `false` | By default the connections and settings APIs accept only `https://*.atlassian.net` (or `*.jira.com`) for Jira, `*.freshservice.com` / `*.freshdesk.com` for Freshworks, and HTTPS webhook URLs on public host names. Set to `true` for Jira Data Center or other self-hosted/internal hosts. Applies when connections or settings are saved; already stored ones keep working. |
| `ALLOW_INSECURE_LOCAL` | Boolean string | `false` | Set `true` only for isolated development on `127.0.0.1`, `::1`, or `localhost`; allows missing tokens and skips dashboard login. |

Generate the management secret with `openssl rand -hex 32`. The dashboard presents a login page (`/login`) that validates the management token via `POST /api/login` and stores an `HttpOnly`, `SameSite=Strict` session cookie in SQLite for `SESSION_TTL_HOURS` (default 24 hours). See [Deployment](deployment.md#2-environment-configuration) for startup and management authentication.

Jira/Freshworks credentials (named connections) and alert settings are stored in SQLite through the dashboard/API. The service does not read `JIRA_*`, `FRESH_*`, or `ALERT_*` environment variables.

### Logging Output Format by Environment

As configured in [`src/server.ts`](../src/server.ts):

- **Development (`NODE_ENV !== 'production'`)**: Logs are formatted with `pino-pretty` with colorized output, human-readable ISO timestamps, and formatted stack traces for local development and debugging.
- **Production (`NODE_ENV=production`)**: Outputs structured, single-line JSON log events directly to `stdout`. This format is optimized for log shippers and aggregators (such as Datadog, Grafana Loki, AWS CloudWatch, and ELK Stack).

```typescript
// From src/server.ts
const fastify = Fastify({
  logger: {
    level: process.env.LOG_LEVEL || 'info',
    transport:
      process.env.NODE_ENV !== 'production'
        ? {
            target: 'pino-pretty',
            options: { colorize: true }
          }
        : undefined
  }
});
```

---

## 2. Connections and Application Settings

Jira and Freshworks credentials live in the `connections` table; alerting targets and other application settings are JSON records in the `settings` table. Both are defined in [`src/db/database.ts`](../src/db/database.ts) and are managed through the dashboard or REST API without restarts.

```sql
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
);
```

Settings are retrieved and persisted using [`AppDatabase.getSetting`](../src/db/database.ts) and [`AppDatabase.setSetting`](../src/db/database.ts); connections use `getConnections`, `getConnection`, `saveConnection` and `deleteConnection`.

**Encryption at rest.** When `SETTINGS_ENCRYPTION_KEY` is set, every `connections.config` value and the `notification_config` setting (the alert destinations with their webhook URLs, API keys and signing secrets) are stored as `enc:v1:<iv>:<tag>:<ciphertext>` (AES-256-GCM, key derived with scrypt). Credentials already stored as plaintext are encrypted on the next start. With a wrong key the service refuses to start (`Stored credentials could not be decrypted; check SETTINGS_ENCRYPTION_KEY`): the key is checked against every encrypted connection and the encrypted `notification_config`. To change the key, see **Rotating the key** below. If the key is removed later, the service starts, but the encrypted connections cannot be read: their rules show `… cannot be read: SETTINGS_ENCRYPTION_KEY is required to read stored credentials; …` and are skipped, and the Connections tab lists them as **Configuration cannot be read** ([§2.1](#21-connections)); the encrypted `notification_config` cannot be read either, so no alert is sent ([§2.3](#23-alert--notification-configuration-notification_config)). Every start with the key encrypts all stored connections, so removing it normally stops every rule; only connections saved after the key was removed still work. Set the key again and restart ([Project Pitfalls §25](project-pitfalls.md)). Without the key, values stay plaintext and the service logs a warning at startup; the dashboard's Inbox also lists the missing key as a warning, counted in its badge, until the key is set. See [Database Schema](database.md).

**Rotating the key.** To change a key that is still known, set `SETTINGS_ENCRYPTION_KEY` to the new key and `SETTINGS_ENCRYPTION_KEY_PREVIOUS` to the old one, then restart. At that start, in the same transaction that encrypts plaintext values, every `connections.config` value and the `notification_config` setting that only the previous key decrypts are re-encrypted with the new key; values the new key already decrypts are left as they are. The log then reports `Encryption key rotation complete: …` with the number of re-encrypted values in `reencrypted`; remove `SETTINGS_ENCRYPTION_KEY_PREVIOUS` afterwards. If a connection or `notification_config` decrypts with neither key, the service refuses to start (`Stored credentials could not be decrypted; check SETTINGS_ENCRYPTION_KEY and SETTINGS_ENCRYPTION_KEY_PREVIOUS`) and no stored value is changed. `SETTINGS_ENCRYPTION_KEY_PREVIOUS` without `SETTINGS_ENCRYPTION_KEY` also refuses the start, before the database is opened (`SETTINGS_ENCRYPTION_KEY_PREVIOUS is set without SETTINGS_ENCRYPTION_KEY; set the new key in SETTINGS_ENCRYPTION_KEY, or remove both`). Leaving the previous key set is harmless: later starts change nothing and log `SETTINGS_ENCRYPTION_KEY_PREVIOUS is set, but no stored credential is encrypted with it; remove it`. The legacy rows below never stop a rotation: they are re-encrypted when the previous key decrypts them and are otherwise left as they are. No backup is taken automatically, and every backup made before the rotation still holds the credentials under the old key. The procedure is in [Deployment](deployment.md#rotating-the-encryption-key).

**Lost key.** What was encrypted with a lost key cannot be recovered; it has to be entered again. To move to a new key without the old one:

1. Start the service without `SETTINGS_ENCRYPTION_KEY` and without `SETTINGS_ENCRYPTION_KEY_PREVIOUS` (remove both).
2. On the **Connections** tab, replace the configuration of every connection that cannot be read (or delete it); see [§2.1](#21-connections).
3. On the **Notifications** tab, discard the saved destinations (**Discard saved destinations**); see [§2.3](#23-alert--notification-configuration-notification_config).
4. Start the service with the new key. Everything saved without a key is stored in plaintext until then and is encrypted at this start. Add the alert destinations again.

A connection or `notification_config` still encrypted with the old key makes the start with the new key fail with `Stored credentials could not be decrypted; check SETTINGS_ENCRYPTION_KEY`; start without the key again and finish steps 2 and 3. The legacy rows below do not block it.

**Legacy settings.** Earlier versions kept one Jira and one Freshworks account in the `jira_config` and `fresh_config` settings rows. Those rows are no longer read. They are not migrated or deleted (and stay encrypted if a key is set): create connections instead, then assign them to your integrations. Startup does not check their encrypted values against the key, so a row encrypted with a lost key does not stop a start with a new key.

### 2.1 Connections

A connection is a named set of credentials for one Jira site or one Freshworks account. You can create several of each (for example two Jira sites, one Freshservice and one Freshdesk account). An integration rule picks exactly one Jira connection and one Freshworks connection; several integrations can share a connection. Connections are managed on the dashboard's **Connections** tab or through [`/api/connections`](api-reference.md#connections).

Each connection is stored in the `connections` table as `{ id, type: 'jira' | 'fresh', name, config, createdAt, updatedAt }` ([`JiraConnection` / `FreshConnection`](../src/types/index.ts)); `config` is the JSON described below. Saving a connection (`POST` and `PUT`) always tests the credentials against the provider first, so a connection that cannot authenticate is never stored. The API never returns `apiToken` or `apiKey`; editing with a blank secret keeps the stored one, unless the Jira site URL or email, or the Freshworks domain or platform, changes: then the secret must be re-entered (`400` otherwise, before any provider call). The type of an existing connection cannot be changed.

**A connection that cannot be read.** A connection whose stored configuration cannot be read (encrypted while `SETTINGS_ENCRYPTION_KEY` is not set, or not valid) stays listed: `GET /api/connections` returns it in its place as `{ id, name, type, createdAt, updatedAt, usedBy, unreadable: true, error }`, without `config`, where `error` is `<Jira|Freshworks> connection "<name>" (<id>) cannot be read: ` followed by the next step (see [§3.0](#30-connections-jiraconnectionid-freshconnectionid)). The **Connections** tab shows it as **Configuration cannot be read** with that message and offers **Replace configuration** (also opened by **Edit connection** on its polling item in the Inbox) and **Delete**, but no **Test** (`POST /api/connections/:id/test` answers `409` with the message). If the service only lacks the key the connection was saved with, start it with that key instead of replacing it.

- **Replace configuration** (`PUT /api/connections/:id`, same body as an edit) replaces the whole configuration; nothing stored is reused. Every field is entered again and the secret is required (`400` on `config.apiToken` or `config.apiKey` otherwise: `Enter the API token: the stored configuration of this connection cannot be read`, or `Enter the API key: …`). The bot ID comes from the form or is filled in by the credential test, as for a new connection, so enter the old one when the bot is not the account the test signs in with.
- A connection with links or non-rejected creation intents also needs `confirmSiteChange: true`: its old site cannot be compared with the new one, so the request answers `409` with `requiresConfirmation` before any provider call, and the dashboard asks **Replace connection configuration** first. Confirm only if it is the site those records were synchronized with; the connection's links then join the new site's group ([Project Pitfalls §18](project-pitfalls.md)).
- The new configuration is tested like any other (`400` with the test error) and written only while the connection still cannot be read (`409 Connection was modified concurrently; retry the update` otherwise). Without the key it is stored in plaintext and encrypted at the next start with the key.
- The wizard lists such a connection as a disabled option `<name> (cannot be read)`, which a new rule never preselects. A rule using it can still be saved disabled (so the **Sync rules** toggle can disable it); saving it enabled answers `409 The rule cannot be saved enabled: <message>`.

Deleting a connection that an integration references is refused with `409`. Changing the connections of an integration that already has links is refused with `409`; see [Integration rules](#3-integration-rules-configuration-model).

**Used by.** The **Used by** line of a connection row opens the rules that use the connection ([`GET /api/connections/:id/dependencies`](api-reference.md#get-apiconnectionsiddependencies)): the direction and state of each, its synced pairs, and its pending, processing and failed queue jobs, with links to **Synced issues** and **Queue** filtered to that rule and to **Sync rules** narrowed by the connection and the rule's name (a text search, so a rule whose name contains it is listed too). Other connections to the same site are listed apart, because their rules do not depend on this one. The numbers are read when the details open and on **Refresh**, and show their time; what could not be read is named, never shown as zero. The edit dialog shows the same numbers under **Rules and work this change affects**. When the server refuses to delete a connection or to change its site, the dashboard names the rules from that answer, also a rule created after the page was loaded.

**Check access.** **Test** proves only the credentials. **Check access** on a readable connection row lists what the connection can do ([`POST /api/connections/:id/diagnostics`](api-reference.md#post-apiconnectionsiddiagnostics)). Opening the panel sends nothing; **Run checks** only reads, so nothing is created or changed in Jira or Freshworks. **Check for** sets the scope: *Connection only*, one of the rules that use the connection (its project and issue type, or its workspace; the default is the first such rule) or, for Jira, *A project…* with a project key. Each step shows its status, an explanation, the next action when there is one, how long it took and when:

- **Confirmed**: the provider answered the read with data the sync can read.
- **Access denied**: the account is not allowed (HTTP 401 or 403, a Jira project it cannot see, or a write permission Jira reports as missing).
- **Not supported**: the product, the plan or the site has no such operation.
- **Temporary error**: a rate limit, timeout, network error or server error, so nothing is known about access.
- **Unexpected answer**: an answer the sync cannot read.
- **Not confirmed**: a read cannot prove it, for example an empty list.
- **Not checked**: the step did not run, for the reason shown. After a rate limit the run stops and the panel says until when the site is paused.

Write rights are mostly **Not confirmed**, because nothing is written to test them: Freshworks has no read that shows them and a scoped Jira token does not tell its scopes. Only Jira on the site URL reports its write permissions. A result is not stored, and it disappears when the connection changes.

Records are identified by connection plus key: `ABC-1` on two Jira connections are different issues, and ticket `#5` in Freshservice and in Freshdesk are different tickets. See [Sync Engine](sync-engine.md#connection-scoped-identity).

Linking is 1:1 per site: a record linked, or being created, through one connection counts as linked for every other connection to the same site (Jira `baseUrl`; Freshworks domain and platform). A rule on a second connection to that site skips such a record instead of creating a duplicate, whatever its target account, so each record has one counterpart per site. To switch credentials (for example to a service account), edit the existing connection instead of adding a second one to the same site ([Project Pitfalls §18](project-pitfalls.md)).

#### Jira connection (`type: 'jira'`)

Typed by [`JiraConfig`](../src/types/index.ts).

| Field | Type | Required | Description |
| :--- | :--- | :--- | :--- |
| `baseUrl` | string | Yes | Fully qualified URL of the Jira instance (e.g., `https://your-domain.atlassian.net`). |
| `email` | string | Yes | Email address of the service account used for Jira Basic Auth. |
| `apiToken` | string | Yes (on create) | Atlassian API token generated for the service account. |
| `serviceAccountId` | string | Recommended | Jira Atlassian Account ID (`accountId`, e.g., `557058:c3029f64-...`) of the bot/service user. Filled in automatically from the credential test when left blank, and resolved again when the email changes while the ID stays the same. |
| `apiGateway` | boolean | No (request only) | "Scoped API token / service account". When `true`, the server reads the site's cloud ID and routes REST calls through the Atlassian API gateway; see below. Not stored: send it on every update. |
| `cloudId` | string | Read-only | Set by the server from `<baseUrl>/_edge/tenant_info` when `apiGateway` is `true`; a value in the request body is ignored. |

##### Service account identity

`serviceAccountId` identifies comments authored by the sync bot so copied comments do not bounce back. It belongs to the connection, so each Jira site has its own bot identity. Automatic polling reads ticket state without a webhook author; checksums, snapshots, and conflict policies govern field writes.

```json
{
  "baseUrl": "https://company.atlassian.net",
  "email": "jira-sync-bot@company.com",
  "apiToken": "ATATT3xFfGF0...",
  "serviceAccountId": "712020:00000000-0000-4000-8000-000000000001"
}
```

##### Service accounts and scoped API tokens

Atlassian [service accounts](https://support.atlassian.com/user-management/docs/manage-api-tokens-for-service-accounts/) can only use *scoped* API tokens, and scoped tokens only authenticate through the API gateway `https://api.atlassian.com/ex/jira/{cloudId}`; on the site URL Jira answers 401 (or empty results). Authentication stays Basic `email:token`, with the generated `…@serviceaccount.atlassian.com` email. OAuth 2.0 credentials are not supported.

- Tick **Scoped API token / service account** on the connection (API: `config.apiGateway: true`) and keep `baseUrl` as the site URL (`https://<site>.atlassian.net`). The server reads the cloud ID anonymously from `https://<site>.atlassian.net/_edge/tenant_info` (HTTPS `*.atlassian.net` only, no redirects), stores it as `cloudId`, and tests the credentials through the gateway.
- `baseUrl` stays the site URL: `/browse/` links written to Freshworks, the dashboard links and the site identity of the connection keep using it. Switching an existing connection between the site URL and the gateway on the same site does not need `confirmSiteChange` and may keep the stored token.
- Create the token with the classic scopes `read:jira-work`, `write:jira-work` and `read:jira-user`. Granular scopes have been reported to reject issue and comment creation with "scope does not match".
- The service account needs the same project roles (and, for Jira Service Management, agent access) as the user account it replaces; issues it cannot browse are invisible to polling and to creation recovery.
- Jira Cloud only: Data Center has no gateway.

### 2.2 Freshworks connection (`type: 'fresh'`)

Typed by [`FreshConfig`](../src/types/index.ts).

| Field | Type | Required | Description |
| :--- | :--- | :--- | :--- |
| `platform` | `'freshservice' \| 'freshdesk'` | Yes | Target Freshworks product API flavor (`freshservice` or `freshdesk`). Defaults to `freshservice`. Must match the domain: a `*.freshdesk.com` domain needs `freshdesk` and a `*.freshservice.com` domain needs `freshservice`; saving a connection otherwise is refused (`400`, on the `platform` field). Custom hosts (`ALLOW_CUSTOM_PROVIDER_HOSTS=true`) are not checked. Stored connections are not re-validated. |
| `domain` | string | Yes | Domain of the Freshworks instance (e.g., `helpdesk.freshservice.com` or `company.freshdesk.com`). |
| `apiKey` | string | Yes (on create) | Freshworks API key generated from an admin/agent profile. |
| `serviceAgentId` | number | Required for Jira → Freshworks creation | Freshworks Agent User ID (numeric, e.g., `19001234567`) of the sync bot. Filled in automatically from the credential test when left blank. |
| `dateTimezone` | string | No | IANA time zone of dates, such as `Europe/Copenhagen` (**Time zone of dates** in the connection dialog). Unset means UTC. See [Time zone of dates](#time-zone-of-dates). |

#### Time zone of dates

Freshservice stores a day picked in a date field as midnight in the time zone of the agent's profile and returns it in UTC. For an agent in Copenhagen, 17 December is `2026-12-16T23:00:00Z`, so without a time zone a Jira date field gets 16 December. Set `dateTimezone` to the time zone in the profiles of the agents who pick dates:

- **Freshworks → Jira:** a Jira date field gets the day on which the Freshworks date and time falls in that zone. This applies to every Freshworks field that holds a time, such as `due_by`, on both products. A Jira date-time field gets the same instant as before; a date without a time becomes the start of that day in the zone.
- **Jira → Freshworks:** a date written to a Freshservice date field that holds a time (`date_only: false` in the field catalogue) is stored as the start of that day in the zone, as the Freshservice UI does. Freshdesk date fields hold no time and get the plain date.

Daylight saving time is followed. One connection has one zone, so agents in several time zones can still see a neighbouring day. The rule editor warns when a Jira date field is mapped to such a Freshservice field and the connection has no time zone.

**Existing pairs.** Set the zone before you map dates where you can. Setting or changing it writes nothing by itself, and ordinary polling leaves existing dates alone. A forced sync, or a change of the date mapping, reads them again in the new zone, so a pair whose sides disagree then gets the day of the side the sync runs from. The side that is right depends on where the date was entered:

| The date was | Wrong side | Resync the pair with `direction` |
|---|---|---|
| picked in Freshservice by an agent east of UTC | Jira has the day before | `FRESH_TO_JIRA` |
| written by the Hub from Jira, with agents west of UTC | Freshservice shows the evening before | `JIRA_TO_FRESH` |

Use `POST /api/integrations/:id/links/:linkId/resync` with that `direction`, or enter the date again on the side that is right. The other direction puts the wrong day on both sides. West of UTC, correct the pairs before you use the dashboard's **Resync** or change the date mapping: both can run from Freshworks and move a correct Jira date to the day before. A resync rewrites every mapped field of the pair.

#### Service agent identity

`serviceAgentId` identifies notes authored by the sync bot and skips them during conversation synchronization. It belongs to the connection, so each Freshworks account has its own bot identity. It is not an assigned-agent filter for polling. Tickets created from Jira are raised with this agent as the requester unless a field mapping supplies `requester_id` or `email`; creation fails with a validation error when it is not set.

```json
{
  "platform": "freshservice",
  "domain": "company.freshservice.com",
  "apiKey": "f8a7d90e6b5c4a3b2a1",
  "serviceAgentId": 19001234567,
  "dateTimezone": "Europe/Copenhagen"
}
```

### 2.3 Alert & Notification Configuration (`notification_config`)

Stored as an array of `AlertNotification` records under the existing encrypted setting key `'notification_config'`. Each record extends [`NotificationConfig`](../src/types/index.ts) with a UUID, name, and timestamps. On first access, an existing singleton configuration with a webhook becomes one saved record; subsequent reads keep its ID. Deleting the last record leaves an empty array.

On **Notifications**, use **Add destination** to create a destination, or edit, delete, and test individual saved destinations. Polling status remains on **Settings**; provider credentials are on **Connections**. Webhook URLs and Opsgenie API keys are masked on reads; leaving the URL (or key) empty while editing preserves that record’s saved value for the same channel type. Creating a destination requires a webhook URL (an API key for `OPSGENIE`), including when disabled. Changing the channel type drops the other type's secret. A signing secret is never returned and has no masked form: a record carries only `signingSecretConfigured`, and a signed destination is marked **signed** in the list. Leaving the **Signing secret** field empty while editing a `GENERIC_WEBHOOK` destination keeps the saved secret and a new value replaces it; any other channel type never stores one. An empty field never removes a saved secret: to stop signing, add the destination again without one. The editor also has a **Sync rules** group with one checkbox per rule and a **System alerts** checkbox (see **Routing** below); each saved destination shows its routing, for example `Every sync rule · system alerts` or `2 sync rules · no system alerts`.

| Field | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `id` | UUID | Generated | Stable record identifier. |
| `name` | string | Required | Display name (1–120 characters). |
| `createdAt`, `updatedAt` | ISO timestamp | Generated | Record creation and last update times. |
| `enabled` | boolean | Required | Enables automatic delivery for this destination. |
| `channel` | `'SLACK' \| 'TEAMS' \| 'TEAMS_WORKFLOW' \| 'DISCORD' \| 'OPSGENIE' \| 'GENERIC_WEBHOOK'` | `'SLACK'` | Target alerting protocol and message formatting. `TEAMS` is the deprecated Office 365 Connector `MessageCard`; use `TEAMS_WORKFLOW` for Microsoft Teams. |
| `webhookUrl` | string | `""` | Incoming webhook target endpoint URL. Stored as `""` for `OPSGENIE`. |
| `apiKey` | string | *none* | `OPSGENIE` only (required): API key of an Opsgenie or Jira Service Management Operations "API" integration (letters, digits and dashes, at most 128 characters). Encrypted at rest with the rest of `notification_config` when `SETTINGS_ENCRYPTION_KEY` is set; never returned by the API. |
| `opsgenieRegion` | `'US' \| 'EU' \| 'JSM'` | `'US'` | `OPSGENIE` only: `US` posts to `https://api.opsgenie.com/v2/alerts`, `EU` to `https://api.eu.opsgenie.com/v2/alerts`, `JSM` to `https://api.atlassian.com/jsm/ops/integration/v2/alerts` (Jira Service Management Operations; Opsgenie ends support on 5 April 2027). |
| `notifyOnFailure` | boolean | `true` | When explicitly `false`, `sendFailureAlert()` sends nothing. |
| `notifyOnPermanentFailOnly` | boolean | `true` | Unless explicitly `false`, only alerts flagged `permanent` are sent: fatal and exhausted queue jobs, the first authentication rejection of a job, and a server crash. Per-attempt sync-handler failures are not flagged and are dropped; set `false` to receive them as well. |
| `integrationIds` | string[] | `[]` | The sync rules whose failures this destination receives; omitted or empty means the failures of every sync rule. At most 500 ids of at most 200 characters each; duplicates are removed, and the ids are not checked against the existing rules. See **Routing** below. |
| `includeSystemAlerts` | boolean | `true` | Unless explicitly `false`, the destination also receives system alerts, which belong to no sync rule (server crash, failed database backup). See **Routing** below. |
| `signingSecret` | string | *none* | `GENERIC_WEBHOOK` only (optional): key of the HMAC-SHA256 request signature (see [Alert Channel Payloads](#alert-channel-payloads)). 16 to 256 printable ASCII characters without spaces; it is not trimmed. Encrypted at rest with the rest of `notification_config` when `SETTINGS_ENCRYPTION_KEY` is set; never returned by the API. |

Alerts come from the queue worker (fatal errors, exhausted jobs, and one alert on the first authentication rejection of a job), from the process crash handler (an `uncaughtException` or `unhandledRejection` sends a permanent "Sync server crashed" alert before shutdown), from the sync handlers (every caught failure except a provider rate limit, which postpones the job without an alert (Project Pitfalls §20), before the job is retried), from polling (a permanent "Polling discovery repeatedly failed" alert after three consecutive failed discoveries of a rule) and from the scheduled database backup (a permanent "Database backup failed" alert). Dispatch checks `enabled`, `webhookUrl` (the `apiKey` for `OPSGENIE`), `notifyOnFailure`, `notifyOnPermanentFailOnly`, the routing (`integrationIds`, `includeSystemAlerts`), the per-entity deduplication window and a rate cap separately for each destination. Every enabled destination that matches receives the failure; a failed or slow destination does not block the others. Delivery is non-blocking: `sendFailureAlert()` queues the webhook call and returns without waiting for it, and a failed delivery does not start a deduplication window.

**Routing.** An alert that carries the id of a sync rule is a rule failure: the sync handler failures, the queue worker alerts of a job that names its rule, and "Polling discovery repeatedly failed". A destination receives it when its `integrationIds` is omitted or empty, or contains that id. An alert without a rule id is a system alert: "Sync server crashed", "Database backup failed", and a failure of a job that names no rule. A destination receives it unless `includeSystemAlerts` is `false`. Routing is checked before the deduplication window and the rate cap, so an alert routed elsewhere does not count against a destination's cap and is not reported in its suppressed note.

- Deleting a sync rule does not remove its id from the destinations, because an emptied list would mean every rule. The id that is left matches nothing: a destination whose rules were all deleted receives no rule failures, its line on the **Notifications** tab reads `No existing sync rule (its rules were deleted)`, and the editor lists such an id as **Deleted rule** so it can be unticked.
- An imported rule gets a new id ([Migration](migration.md#sync-hub-exportimport)), so routing to it has to be set again after an import.
- A destination that receives only system alerts has no setting of its own: an empty list means every rule. A list whose ids all match no rule has that effect.
- `PUT /api/notifications/:id` replaces the record, but `integrationIds` and `includeSystemAlerts` left out of the body keep their stored values, so a client that does not send them cannot widen a destination to every rule. The legacy `POST /api/settings/notifications` keeps both as well, but it does not keep a signing secret: the first destination is unsigned after it. Every notification record in an API response carries `integrationIds` (`[]` when unset) and `includeSystemAlerts` (`true` when unset).

**Saved destinations that cannot be read.** The stored value cannot be read when it is encrypted while `SETTINGS_ENCRYPTION_KEY` is not set, or does not decrypt, parse or have the expected shape (an array of objects with a string `id`, or the legacy single object; any `webhookUrl`, `apiKey` or `signingSecret` a string, any `integrationIds` an array of strings). A missing row or JSON `null` means no destinations. The service then writes nothing to the setting and sends no failure alert: `sendFailureAlert()` never fails its caller, logs the reason once and returns `false`. The reason is `Alert destinations cannot be read, so no failure alert is sent: ` followed by `SETTINGS_ENCRYPTION_KEY is required to read stored credentials; start the service with the key they were saved with, or discard them on the Notifications tab`, or `their stored configuration is not valid; discard them on the Notifications tab, or restore the database from a backup`. Health (`GET /api/health/details`) reports it as a problem in area `alerts` (status `degraded`, also during a maintenance pause) and the Inbox as an error in its **Service** group, each with a button that opens the **Notifications** tab.

- `GET /api/notifications` answers `{ notifications: [], unreadable: true, error }`; the other notification routes (`/api/settings/notifications`, `/api/notifications/:id` and the create and test routes) answer `409` with the reason before reading or writing anything.
- The **Notifications** tab (reloaded each time it is opened) shows the reason with **Discard saved destinations** and disables **Add destination**. Discarding (`POST /api/notifications/discard`, after the confirmation **Discard alert destinations**) replaces them with none, so destinations can be added again; their webhook URLs are lost. While the destinations can be read it answers `409 Alert destinations can be read; delete them one at a time`.
- If the service only lacks the key they were saved with, start it with that key instead of discarding them.

### 2.4 Data Retention (`retention_config`)

`{ "logsDays": 14 }`, saved from Settings → Data retention or `POST /api/settings/retention`. Not a secret and never encrypted. It applies to the Activity logs and to the item lists of finished historical migrations (`COMPLETED`, `FAILED`, `CANCELLED`); the migration tasks and their counters stay, and `PAUSED` tasks keep their lists.

- `logsDays` is an integer from 1 to 365. The effective value is the saved setting, then `RETENTION_LOGS_DAYS`, then 30.
- It applies at the next hourly purge, no restart needed. Lowering it permanently deletes older `sync_logs` rows at that purge.
- `RETENTION_COMPLETED_JOBS_HOURS` and `RETENTION_FAILED_JOBS_DAYS` stay environment-only.
- Debug traces have their own card and setting, see [§2.7](#27-debug-trace-retention-trace_retention).

### 2.5 Database Backups (`backup_config`)

`{ "enabled": true, "intervalHours": 24, "keep": 7 }`, saved from Settings → Database backup or `POST /api/settings/backup`. Not a secret and never encrypted.

- Defaults: enabled, every 24 hours, keep 7. `intervalHours` is an integer from 1 to 168, `keep` from 1 to 90.
- A timer checks every 10 minutes and backs up when the newest backup is older than `intervalHours`. Changes apply without a restart.
- Backups go to `backups/` next to `DB_PATH`. Downloads need `SETTINGS_ENCRYPTION_KEY`. See [Deployment](deployment.md#database-backups) for off-site copies and restore.

#### Alert Channel Payloads
- **Slack**: Sends a rich Slack Block Kit message card with error traces, entity key, trigger source, and red danger accent (`#ef4444`).
- **Microsoft Teams (Workflows)** (`TEAMS_WORKFLOW`): Sends an Adaptive Card (v1.4) wrapped in a `message` with an attachment: a red title, the message, a FactSet (Entity, Source, Time) and the error in a monospace block. Message and error are clipped to 3000 characters each. Create the URL in Teams with the "Send webhook alerts to a channel" workflow.
- **Microsoft Teams (Office 365 Connector, deprecated)** (`TEAMS`): Sends an Office 365 Connector `MessageCard` with structured key-value section facts. It keeps working unchanged, but Microsoft is retiring Connectors; there is no automatic migration, because a connector URL does not work as a workflow URL.
- **Discord**: Sends a rich embed with the entity key, trigger source, sanitized error, and timestamp. Payload text is bounded to Discord limits and mentions are disabled.
- **Opsgenie** (`OPSGENIE`): Sends an Opsgenie Alerts API v2 "create alert" `POST` with `Authorization: GenieKey <apiKey>`. The `alias` is derived from the same entity and error key as the 2-minute deduplication, so repeats of one failure on one record update one open Opsgenie alert instead of opening new ones. No priority is set (Opsgenie default P3). The test alert opens a real alert (priority P5) that the operator closes.
- **Generic Webhook**: Sends a clean JSON payload (`POST`) with fields `{ event: "sync_failure", title, message, entityKey, triggerSource, error, timestamp }`. With a `signingSecret`, the failure alert and the test alert also carry the headers `X-SyncHub-Timestamp: <Unix time in seconds>` and `X-SyncHub-Signature: sha256=<hex>`, the HMAC-SHA256 of `<timestamp>.<raw request body>` keyed with the secret; without one the request has no extra headers. See [External Integrations §4](external-integrations.md#4-alert-channels--notification-subsystem) for how a receiver verifies it.
- **Deduplication Rate Limit**: For each saved destination, automatically suppresses duplicate alerts for the same entity and error signature within a 2-minute (120,000 ms) window to prevent webhook floods during network outages.
- **Per-Destination Cap**: At most 10 alerts are sent per destination per 10-minute window. Further alerts are dropped and counted; the next alert sent after the window ends carries a note with the number suppressed.

Create via `POST /api/notifications` (edit via `PUT /api/notifications/:id`):

```json
{
  "name": "Operations Slack",
  "enabled": true,
  "channel": "SLACK",
  "webhookUrl": "https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX",
  "notifyOnFailure": true,
  "notifyOnPermanentFailOnly": true
}
```

### 2.6 Maintenance Pause (`maintenance_paused`)

`{ "paused": true, "since": "2026-11-05T14:00:00.000Z", "resumedAt": null }`, set from Settings → Maintenance pause (or the **Resume sync** button of the dashboard banner) or `POST /api/settings/maintenance` with `{ "paused": true }` or `{ "paused": false }`. Not a secret and never encrypted.

- While paused, polling starts no pass, the queue worker claims no job and historical migrations wait before their next listing page or item (an item already being synced finishes, like the running queue jobs); starting, resuming or retrying a migration returns 409 (a dry run is allowed). Rules keep their `enabled` flag. A [link reconcile](api-reference.md#post-apiintegrationsidreconcile-links) after a restore starts and runs while paused: it writes nothing to Jira or Freshworks.
- Manual pushes, resyncs, retries, manual sync, creation-intent resolutions and rejections and the initial sync of a manual link are accepted and wait in the queue. Waiting jobs use no attempts, and polling checkpoints do not move, so the first cycle after the resume catches up the paused window. Poll Now (`POST /api/integrations/:id/poll`) is refused with 409 instead, and so is a manual link with pairing artifacts (the default), whose artifacts are written to Jira and Freshworks inside the request; a link without them is accepted.
- `since` is when the current pause began; `resumedAt` is when the last pause ended (health counts polling and queue waits from it after a resume).
- Read on every check: a pause or resume applies at once and survives restarts. A missing or invalid row means not paused.

**Planned maintenance windows** (table [`maintenance_windows`](database.md#320-maintenance_windows)) are planned in Settings → Maintenance windows or with the [API](api-reference.md#post-apisettingsmaintenancewindows). They are separate from the pause: ending a window never lifts the pause, another window or a site's rate-limit pause, after which the rules' own operating schedules apply.

| Field | Meaning |
|---|---|
| Applies to | Every rule, or one connection. A connection window holds every rule that uses it on either side, in both directions; other rules go on. Another connection to the same site is not covered: its rules go on calling that site (the preview names them) |
| Start, end | Local date and time of the time zone. It holds from the start (included) to the end (excluded). The start cannot be more than ten minutes in the past (a start within them holds sync at once), the end must be after the start and in the future |
| Time zone | IANA name, such as `Europe/Kyiv` or `UTC` |
| Resume mode | `AUTO`: ends by itself. `MANUAL`: the end is the planned one, and sync stays held until an operator ends the window |
| Reason | Required, 1 to 200 characters |

- **Clock changes.** A local time that the clock skips when it goes forward is refused. A time that occurs twice when it goes back needs its UTC offset (`startOffset`, `endOffset`); the dashboard offers both.
- **After the start** only the end, time zone, resume mode and reason can change.
- A window has no timer: its state comes from the stored row and the clock, so a restart changes nothing.
- A window holds what the pause holds, with the same exceptions, for its rules: the worker does not claim their jobs, polling skips them without writing `polling_state`, their running migrations wait, and Poll Now, a migration start, resume or retry and a manual link with pairing artifacts are refused with 409. Work already running finishes.
- See [Deployment](deployment.md#maintenance-windows) for a maintenance-window procedure and [Project Pitfalls §23](project-pitfalls.md).

### 2.7 Debug Trace Retention (`trace_retention`)

`{ "traceHours": 24, "failedTraceDays": 7, "maxMb": 1024 }`, saved from Settings → Debug trace retention or `POST /api/settings/trace-retention`. Not a secret and never encrypted. The traces themselves live in their own file ([Database §3.18](database.md#318-the-trace-file-tracesdb)), never in the main database.

- `traceHours` is an integer from 1 to 168 (default 24): how long traces are kept. `failedTraceDays` is an integer from 1 to 30 (default 7): how long the traces of failed executions are kept. A failed trace is kept for the longer of the two, so `max(traceHours, failedTraceDays × 24)` hours. `maxMb` is an integer from 100 to 102400 (default 1024): the size cap of the trace file.
- Each value resolves on its own: the saved setting when it is an integer in range, then the environment variable (`TRACE_RETENTION_HOURS`, `TRACE_FAILED_RETENTION_DAYS`, `TRACE_MAX_MB`), then the default. The card shows where each value comes from.
- Applies at once after a save (a purge starts) and at the hourly purge, no restart needed. Lowering a value permanently deletes older traces. Above the size cap, the oldest traces that did not fail are evicted first, then the oldest failed ones, until the file is under 90% of the cap.
- Saving is recorded in the admin audit log as `settings.trace_retention.update` (the three values, nothing else).

---

## 3. Integration Rules Configuration Model

Integration rules define how a specific Jira Project and Issue Type pair maps to a Freshworks ticket category or department. They are persisted in the `integrations` table in [`src/db/database.ts`](../src/db/database.ts) and modeled by [`IntegrationRule`](../src/types/index.ts).

```typescript
export interface IntegrationRule {
  id: string;
  name: string;
  slug?: string;
  enabled: boolean;
  jiraConnectionId?: string | null;
  freshConnectionId?: string | null;
  jiraProjectKey: string;
  jiraIssueType: string;
  freshTicketType?: string;
  freshDepartmentId?: number; // Freshservice only: an enabled rule on a Freshdesk connection with a department is refused (400); the rule editor hides it for Freshdesk and a save from the editor clears it there
  freshGroupId?: number; // groups belong to a workspace: with `freshWorkspaceId` the editor lists those of that workspace
  freshWorkspaceId?: number; // Freshservice only, refused on an enabled Freshdesk rule (400): the one workspace the rule lists, takes new tickets from and creates tickets in; unset lists and creates in the primary workspace
  freshCompanyId?: number; // Freshdesk only, refused on an enabled Freshservice rule (400): matches new tickets, never sent on create
  freshProductId?: number; // Freshdesk only, refused on an enabled Freshservice rule (400): matches new tickets and is set on create
  direction: SyncDirection;
  conflictResolution: ConflictResolution;
  statusMappings: StatusMappingItem[];
  priorityMappings: PriorityMappingItem[];
  userSync: UserSyncConfig;
  fieldMappings: FieldMapping[];
  issueLinking: IssueLinkingConfig;
  subtaskSync: SubtaskSyncConfig;
  syncComments: boolean;
  syncAttachments: boolean;
  syncOnlyPublicAttachments?: boolean;
  syncInternalNotes: boolean;
  syncInlineImages: boolean;
  pairingCommentEnabled?: boolean;
  technicalSignaturesEnabled?: boolean;
  jiraUnflaggedCommentVisibility?: 'INTERNAL' | 'PUBLIC';
  jiraCustomFieldForTicketId?: string;
  freshCustomFieldForIssueKey?: string;
  freshResolveFields?: FreshResolveField[];
  freshBypassMandatoryOnResolve?: boolean;
  jiraTransitionFields?: JiraTransitionField[];
  jiraTransitionPaths?: JiraTransitionPath[];
  freshClosedStatuses?: number[];
  onRemoteDelete?: 'MARK_MISSING' | 'ADD_INTERNAL_NOTE' | 'CLOSE_COUNTERPART';
  remoteDeleteClose?: { jiraStatus?: string; freshStatus?: number; addNote?: boolean };
  onCommentDelete?: 'IGNORE' | 'MARK_DELETED';
  titleTemplates?: { freshSubject?: string; jiraSummary?: string };
  commentHeaderTemplates?: { freshNote?: string | false; jiraComment?: string | false };
  labelTagFilter?: { mode: 'ALLOW' | 'DENY'; patterns: string[] };
  filterJiraJql?: string;
  triggerFilters?: TriggerFiltersConfig;
  workingOnWeekends?: boolean;
  workingHoursFrom?: string;
  workingHoursTo?: string;
  scheduleTimezone?: string;
  workingDays?: number[];
  holidayDates?: string[];
  resyncChecks?: boolean;
  pollingIntervalSeconds?: number;
  linkedSweep?: { activeEnabled: boolean; activeIntervalMinutes: number; closedEnabled: boolean; closedIntervalMinutes: number };
  createdAt: string;
  updatedAt: string;
}
```

Scopes of rules may overlap, but no rule takes precedence: when several enabled rules match a new record, the first rule whose job creates the counterpart keeps it, and the others skip it ([Sync Engine §2](sync-engine.md#2-event-flow)). Give such rules disjoint scopes when a record must reach a particular rule.

**Freshservice workspace (`freshWorkspaceId`).** A Freshservice account can have several workspaces, and one rule reads one of them: the workspace named by `freshWorkspaceId` (a positive integer), or the account's primary workspace when it is unset. An account with several workspaces needs one rule per workspace; a rule without a workspace on such an account still reads only the primary one, and the editor says so. Such a rule does not check the workspace of a ticket, so a manual sync or a migration query that names another workspace can still take one of its tickets. The value is never `0`: the provider's "all workspaces" value answers an account with one workspace with an empty list ([Project Pitfalls §45](project-pitfalls.md)). Changing a rule's workspace backfills nothing; older tickets of the new workspace need [Bulk Migration](migration.md). Groups and ticket types belong to a workspace, so the editor lists those of the chosen one. The connection's API agent needs a role in the workspace: the workspace list shows every workspace of the account, but for one without a role the editor's field and group lists stay empty, its ticket type list falls back to Incident and Service Request, and polling fails with HTTP 403. An enabled rule with a workspace on a Freshdesk connection is refused (`400 Freshdesk has no workspaces; clear the Freshservice workspace of this rule`); a disabled one keeps it, like the other options a product lacks. The workspace travels in export, import, declarative apply and rollback like the group id, and rule history labels it **Freshservice workspace**.

### 3.0 Connections (`jiraConnectionId`, `freshConnectionId`)
Each rule references one [Jira connection](#21-connections) and one [Freshworks connection](#22-freshworks-connection-type-fresh) by ID (columns `jira_connection_id`, `fresh_connection_id`). `null` or absent means unassigned.

- `POST /api/integrations` validates that each ID exists and has the right type (`400` otherwise), and an **enabled** rule requires both (`400`). The type comes from the connection row, so a connection that cannot be read still counts; only an enabled rule reads the configurations, and is refused with `409 The rule cannot be saved enabled: <message>` when one cannot be read.
- A rule without both connections is skipped by polling and sync until they are assigned; its polling state shows `No Jira/Freshworks connection assigned`. Integrations that existed before connections were introduced start in this state. A rule whose connection cannot be read is skipped the same way, and its polling state shows `<Jira|Freshworks> connection "<name>" (<id>) cannot be read: ` followed by the next step: `SETTINGS_ENCRYPTION_KEY is required to read stored credentials; start the service with the key they were saved with, or replace its configuration on the Connections tab`, or `its stored configuration is not valid; replace its configuration on the Connections tab, or restore the database from a backup`. When one connection is damaged, other rules keep running; when the key was removed, normally no rule runs (see **Encryption at rest** in [§2](#2-connections-and-application-settings), and [§2.1](#21-connections) for replacing the configuration).
- Once the rule has links, its connections cannot be changed (`409`): link identity is scoped by connection, so unlink the records or delete the integration first. Assigning connections to a rule that has none (including one with links from before connections existed) is allowed and stamps those existing links with the chosen connections; if that would collide with links already stored for the connection, the request fails with `409`. Any connection change is also refused with `409` while a sync job or historical migration of the rule is running, and moving away from an existing connection is refused while the rule has non-rejected creation intents (resolve or reject them first, see [Resolving uncertain remote creations](api-reference.md#resolving-uncertain-remote-creations)). A move away from an existing connection deletes the rule's waiting and failed discovery and manual-sync jobs of that side and restarts that side's discovery from the current time, like a first activation ([Scheduled Synchronization](polling.md#changing-a-rules-connections)).
- The Freshservice/Freshdesk ticket-type check uses the platform of the chosen Freshworks connection.
- Export omits both IDs and names the connections instead (`jiraConnectionName`, `freshConnectionName`). Import (and external import of a new rule) leaves them unassigned; reassign them on the target instance. [Declarative apply](api-reference.md#post-apiintegrationsapply) assigns the connections of those names. Replacing an existing rule through external import keeps its connections.

### 3.1 Direction (`direction`)
Specifies which way the synchronization flow operates:
- `BIDIRECTIONAL`: Full two-way sync. Changes in Jira mirror to Freshworks, and changes in Freshworks mirror to Jira.
- `JIRA_TO_FRESH`: One-way sync. Jira issues create and update Freshworks tickets; inbound Freshworks events are ignored.
- `FRESH_TO_JIRA`: One-way sync. Freshworks tickets create and update Jira issues; inbound Jira events are ignored.

### 3.2 Conflict Resolution (`conflictResolution`)
Controls precedence when concurrent changes occur on both systems:
- `LAST_WINS` (Default): Compares SHA-256 state hashes and update timestamps. The most recent modification updates the opposite platform.
- `JIRA_WINS`: Suppresses Freshworks-to-Jira field writes on linked records; enabled comment and attachment synchronization continues.
- `FRESH_WINS`: Suppresses Jira-to-Freshworks field writes on linked records; enabled comment and attachment synchronization continues.

### 3.3 Feature Flags & Toggles
Stored as boolean integer columns in SQLite:

| Flag Name | DB Column | Default | Description |
| :--- | :--- | :--- | :--- |
| `syncComments` | `sync_comments` | `1` (true) | Synchronize public replies and user comments bidirectionally. |
| `syncAttachments` | `sync_attachments` | `1` (true) | Mirror files, attachments, and logs between systems. |
| `syncOnlyPublicAttachments`| `sync_only_public_attachments`| `0` (false) | When enabled, only public attachments are synced; internal files are skipped. While an internal comment has a file that matches no attachment, only files embedded in a public comment or the description are synced. |
| `syncInternalNotes` | `sync_internal_notes` | `1` (true) | Map Jira internal comments (`jsdPublic: false`) to Freshservice private notes. |
| `syncInlineImages` | `sync_inline_images` | `1` (true) | Extract inline images from Jira ADF / Freshworks HTML and embed reciprocally. |
| `pairingCommentEnabled` | `pairing_comment_enabled` | `1` (true) | Automatically post a pairing confirmation comment/note containing the reciprocal ticket link and anti-loop token upon initial creation. |
| `jiraUnflaggedCommentVisibility` | `jira_unflagged_comment_visibility` | `'INTERNAL'` | Visibility of Jira comments that have no `sd.public.comment` property: `INTERNAL` (private note) or `PUBLIC`. Restricted comments are always internal; explicit flags are always honored. |
| `technicalSignaturesEnabled` | `technical_signatures_enabled` | `1` (true) | Include technical signatures in newly synced comments and Freshworks attachment notes. |
| `freshBypassMandatoryOnResolve` | `fresh_bypass_mandatory_on_resolve` | `0` (false) | Send `bypass_mandatory=true` on the Jira-to-Freshservice update that resolves or closes a ticket, or changes one that stays Resolved or Closed (see [3.5.1](#351-resolve-and-close-fields-freshresolvefields-freshbypassmandatoryonresolve)). The list `freshResolveFields` is stored as JSON in `fresh_resolve_fields`. |
| `onRemoteDelete` | `on_remote_delete` | `'MARK_MISSING'` | What happens to the other record when a record of a pair is deleted ([3.16](#316-deleted-records-and-comments)). |
| `onCommentDelete` | `on_comment_delete` | `'IGNORE'` | What happens to the copy of a deleted comment or note ([3.16](#316-deleted-records-and-comments)). |

Disabling technical signatures requires correctly configured bot accounts on the relevant target systems for loop prevention. The setting affects only future messages; existing messages are not changed. An uncertain write is not automatically republished and may require manual review. Pairing comments, creation and task markers, and recovery filenames are unaffected.

`freshTicketType` selects the ticket type for new records and routing. Freshservice incident creation uses the ticket API. Freshservice Service Request creation is not supported: its catalog API needs an item and item-specific fields, and safely recovering an uncertain create requires a separate idempotency design. Such requests fail before a create is attempted. Existing Service Requests may still sync to Jira. Freshdesk types use its regular ticket API.

The editor's **Data visibility** report ([Stage 2](#4-setup-wizard-dashboard-ui)) shows what these flags, the direction, the conflict policy and the field mappings let cross: descriptions, each kind of comment, files, inline images and the pairing messages, per direction, and who can normally read the copy. It reads no record, sends no request and changes nothing; [`src/web/dataVisibility.ts`](../src/web/dataVisibility.ts) computes it from the form with the engine's own visibility rules. Each cell has a state: **Copied**; **Depends on the item** (the source item decides, the cell says how); **Not copied**; **Sync Hub message** (the pairing message, which Sync Hub writes itself, also in a one-way rule); **Does not exist there** (the source system has no such content). The audience is what the products normally do: portal settings, project permissions and issue security are not read, and while the Jira project type is not known both the Jira Service Management case and the other case are named.

### 3.4 Dynamic Field Mappings (`fieldMappings`)
Configured as an array of [`FieldMapping`](../src/types/index.ts) objects.

```typescript
export interface FieldMapping {
  id?: string;
  jiraField: string;
  freshField: string;
  direction: SyncDirection;
  valueMapping?: ValueMapping[];
  defaultValueOnCreate?: string;
  syncOnCreate?: boolean;
  syncOnUpdate?: boolean;
  emptyFallback?: string;
  condition?: {
    jiraFilters?: TriggerFilterNode[];  // checked on the Jira issue when the row writes Jira -> Freshworks
    freshFilters?: TriggerFilterNode[]; // checked on the ticket when the row writes Freshworks -> Jira
  };
}
```

- **Conversion**: Mappers apply `valueMapping` when present and convert the Jira `description` field from ADF to HTML based on its field name. Freshworks → Jira values are then shaped by the Jira field type read from the edit or create screen (select options by id, user pickers by account id, numbers, dates, labels, paragraphs as ADF); a value Jira cannot take leaves only that field out, with a `SKIPPED` log entry. Jira → Freshworks writes a Jira user as its Freshworks agent id and a Jira paragraph into a Freshworks custom field as plain text. See [Sync Engine: Value Conversion](sync-engine.md#value-conversion) and [Project Pitfalls §9](project-pitfalls.md#9-freshworks--jira-field-values-are-shaped-by-the-jira-field-schema). The former `transformType` property was removed; old exports that still contain it import fine (the key is dropped).
- **Lifecycle Control**:
  - `syncOnCreate` (boolean, default: `true`): If `false`, the field is ignored during initial ticket creation.
  - `syncOnUpdate` (boolean, default: `true`): If `false`, subsequent modifications will not overwrite the destination field.
  - `defaultValueOnCreate` (string): Applied **only** during initial ticket/issue creation if the source field is blank. It never overwrites values on updates.
  - `emptyFallback` (string): Fallback string used whenever the source field is empty or `null` during any sync event.
- **Condition** (`condition`): the row syncs a record only when the record meets it. Each list is checked on the record the value comes from, with the same nodes as [trigger filters](#38-trigger-filters-triggerfilters) (conditions and `ALL` / `ANY` groups, two levels at most, the same operators, no lifecycle scopes). All top-level nodes must hold; an absent or empty list always holds. When the condition is not met, the row is skipped whole, default and fallback included, and the target keeps its value. When it starts to hold, the value is sent once at the next sync, even if the source did not change. When it ends, nothing is sent. A row cannot have a condition for a direction it does not sync, or in a direction where it writes the title (subject, summary) or the description; reading the description as the source is allowed. Details: [Sync Engine: Conditions](sync-engine.md#conditions) and [Project Pitfalls §57](project-pitfalls.md#57-a-field-mapping-condition-is-a-switch-of-one-row-for-one-record).
- **Ownership of the default sync**: summary/subject, description, status, priority and assignee/responder sync without a mapping (the status and priority matrices, user mappings). A mapping whose destination is one of them takes that destination over in its direction, also while its `syncOnCreate`/`syncOnUpdate` is off or its condition is not met (then nothing is written there, and for status, priority and assignee/responder the status rows, priority rows and user mappings stay off). A one-way mapping keeps the other direction from writing only its own pair: Jira → Freshworks `summary` → `subject` stops the Freshworks subject from reaching the Jira summary, while Jira → Freshworks `status` → `custom_fields.cf_jira_status` (a mirror into another field; `status.name`, `priority.name` or `assignee.accountId` count as the status, priority or assignee) leaves the Freshworks status → Jira status sync of the matrix as it is; on a linked pair, after such a status change the next Jira → Freshworks sync that updates fields (not under `FRESH_WINS`) updates the mirror (exceptions: [Project Pitfalls §31](project-pitfalls.md#31-one-way-mappings-claim-only-their-own-field-pair)).
- **Several rows for one field**: the first active row into a field wins, in either direction; later rows are not used, also while the first has no value to write. A row is active by its direction, its `syncOnCreate`/`syncOnUpdate` and its `condition`, so create and update, and different records, can use different rows. Spellings of one field count as one (`subject` and `title`, `cf_x` and `custom_fields.cf_x`, Jira `status` and `status.name`). Jira → Freshworks, the winning row also decides when the field is sent and which embedded files go with a description. A later row does not fill in for an empty first one: use `emptyFallback` or `defaultValueOnCreate` for that. In a rule that syncs both ways, removing a one-way row can let Freshworks write a Jira field the row kept out of that direction, so turn off its switches instead; an unused two-way row still runs Freshworks → Jira and can stay. Either edit can make the next sync write the value of the row still in use to linked tickets again, also over an agent's edit.
- **Value Mappings (`valueMapping`)**: Array of `{ from: string, to: string }` pairs for mapping discrete choices (e.g., custom dropdowns). Freshworks → Jira into a Jira select, the mapped value (the row's `from`, or the Freshworks value itself when no row matches) is matched to the field's allowed values by option id, value or name, ignoring case, so `Gold`, `gold` and `Gold (ID: 10257)` select the same option; a value that matches no allowed option leaves the field out of that write. `group_id`, `department_id` (Freshservice), `company_id` and `product_id` (Freshdesk), `status`, `priority`, `source`, `urgency` and `impact` (Freshservice) take and return a numeric Freshworks id or code, so every value needs a row with the number in `to`: `{ "from": "Support Team A", "to": "Support Team A (ID: 101)" }`; a default or fallback value may stay a name when a row maps it, because it passes through the same rows; a row with an empty `to` clears an `_id` field and fails the sync for the others. The rule editor lists the values of these fields with their ids and adds the id to a row that holds only a unique name. When the Jira options are numbers themselves (severity `1`, `2`, `3`), write the bare number in `to` (`{ "from": "1", "to": "3" }`), as the editor does: with `High (ID: 3)` the Jira value `3` would match that row too.
- **Jira labels ⟷ Freshworks tags**: a mapping between Jira `labels` (or `fields.labels`) and Freshworks `tags`, in any direction, creates the target with the source's list, and on updates changes only the items added to or removed from the source since the last sync, so labels or tags that exist only on the target are kept. The rule's `labelTagFilter` decides which items such a mapping syncs. See [3.13](#313-title-templates-comment-headers-and-labels--tags).
- Standard Freshworks fields such as `group_id`, `department_id`, `responder_id`, `requester_id`, `email`, `category`, `sub_category`, `item_category`, `status`, `priority`, and `type` are sent as top-level fields. Other names go under `custom_fields`. Prefix a name with `custom_fields.` to explicitly select a custom field with a standard-looking name (for example, Freshdesk `custom_fields.category`). Configured target values must be valid for the selected provider. Freshdesk accepts a `company_id` only when the ticket's requester belongs to that company, so a Jira → Freshworks mapping to it fails the write for any other requester, the service agent included. The same holds for a standard name only the other product has (`category`, `sub_category`, `item_category`, `urgency`, `impact`, `workspace_id`, `department_id` and `resolution_notes` on Freshdesk; `company_id` and `product_id` on Freshservice): it is sent and the provider refuses the whole create or update with HTTP 400. The rule editor warns about such a mapping ([4.4](#44-draft-preview-jql-test-and-warnings)), the save does not refuse it.

```json
[
  {
    "jiraField": "summary",
    "freshField": "subject",
    "direction": "BIDIRECTIONAL",
    "syncOnCreate": true,
    "syncOnUpdate": true
  },
  {
    "jiraField": "description",
    "freshField": "description",
    "direction": "BIDIRECTIONAL"
  },
  {
    "jiraField": "customfield_10020",
    "freshField": "cf_environment",
    "direction": "BIDIRECTIONAL",
    "defaultValueOnCreate": "Production",
    "valueMapping": [
      { "from": "Prod", "to": "Production" },
      { "from": "Staging", "to": "Staging" },
      { "from": "Dev", "to": "Development" }
    ]
  }
]
```

Two rows into one field: `cf_cause` takes `customfield_A` for a Bug, otherwise `customfield_B`. The row with the condition comes first.

```json
[
  {
    "jiraField": "customfield_A",
    "freshField": "cf_cause",
    "direction": "JIRA_TO_FRESH",
    "condition": {
      "jiraFilters": [{ "field": "issuetype", "operator": "EQUALS", "value": "Bug" }]
    }
  },
  {
    "jiraField": "customfield_B",
    "freshField": "cf_cause",
    "direction": "JIRA_TO_FRESH"
  }
]
```

### 3.5 Status Mappings (`statusMappings`)
Modeled by [`StatusMappingItem`](../src/types/index.ts).

```typescript
export interface StatusMappingItem {
  jiraStatus: string;
  freshStatus: number | string;
  direction?: SyncDirection;
  isCreationDefault?: boolean;
}
```

- **Freshworks Status Codes**: the defaults are `2` (Open), `3` (Pending), `4` (Resolved), `5` (Closed). On Freshservice custom statuses of the account have their own codes from `6` up; on Freshdesk `6` (Waiting on Customer) and `7` (Waiting on Third Party) are built-in statuses and custom ones follow (also larger codes such as `9000`). `freshStatus` accepts any positive integer (or digit string). The rule editor offers the statuses of the rule's Freshworks connection (`statuses` of [`GET /api/fresh/metadata`](api-reference.md#get-apifreshmetadata), read from the `status` ticket field; Freshdesk statuses use the agent label), or the four defaults while they cannot be loaded; **+ Custom** on a row types a code instead. A saved code the connection does not offer stays selected as `Status N (not found)`. A Freshworks code without a row is not mapped to Jira: on a creation `2`–`5` fall back to To Do / In Progress / Done and any other code leaves the Jira status unchanged; on an update, once the rule has Freshworks → Jira rows, every code without a row leaves it unchanged (without such rows the fallback stays). The rule editor lists the connection's statuses without a Freshworks → Jira row (only those outside `2`–`5` when the rule has no such rows) as a warning on the Statuses stage ([4.4](#44-draft-preview-jql-test-and-warnings)).
- **Direction (`direction`)**: per row, `BIDIRECTIONAL` (also when unset), `JIRA_TO_FRESH` (the row is used only for Jira → Freshworks) or `FRESH_TO_JIRA` (only for Freshworks → Jira). Freshworks → Jira uses the first row with the ticket's code whose direction is not `JIRA_TO_FRESH`; without one, a creation (and its post-create resume) falls back for codes `2`–`5` to To Do / In Progress / Done and leaves other codes unchanged. On an update, once the rule has any row usable in Freshworks → Jira (a row whose direction is not `JIRA_TO_FRESH`), a code without its own row leaves the Jira status unchanged, `2`–`5` included: with the default rows a Closed ticket (`5`) no longer moves Jira to Done. A rule without such rows keeps the To Do / In Progress / Done fallback. Jira → Freshworks uses the first row with the issue's status whose direction is not `FRESH_TO_JIRA`; without one a creation still writes the status by keyword (progress/doing/review → `3`, done/resolved/closed → `4`, anything else → `2`). On an update, once the rule has any row usable in Jira → Freshworks (a row whose direction is not `FRESH_TO_JIRA`), a Jira status without its own row leaves the Freshworks status unchanged and no keyword is guessed; a rule without such rows keeps the keyword guess. A `FRESH_TO_JIRA` row therefore stops Jira → Freshworks from writing that Jira status on an update: to sync it both ways keep the row bidirectional, and to sync it only toward Freshworks add a `JIRA_TO_FRESH` row. In either direction the other fields still sync and one `SKIPPED` entry in Activity logs says which status was left and that its row is missing; Freshworks → Jira writes it only for the rows' decision (a rule with Freshworks → Jira rows and none for the code), so a rule without rows or a field mapping that gives no Jira status stays silent. There is no list of ignored statuses: a status without a row is simply not synced in that direction (add a row to sync it). The baseline still takes the new status, so sweeps do not retry it; a row added later for it re-sends it once ([Project Pitfalls §50](project-pitfalls.md#50-with-status-rows-an-update-leaves-a-status-without-its-own-row-alone)). Editing a status row (its direction, its order or the creation default flag included) re-sends a status only to the linked pairs whose recorded baseline status (`statusMapping`) the rows now map to something else, in the direction that reads that side; an unrelated edit re-sends nothing. Removing a row re-sends nothing either and writes no entry, and restoring it later (a rollback, for example) leaves statuses that differ on purpose alone. A row added for a status that had none when it was set re-sends it once, in the direction that reads it; after a removed row, a new one re-sends the status only when it gives another status than the removed row did. In a direction without rows, where the keyword guess or the `2`–`5` fallback was recorded, an added row re-sends only when it maps the status to something else than that guess or fallback (for example a custom code `6`+ that had no Jira status). A link saved before the upgrade keeps the old rule until the first save of its rule after it, or the pair's next run, records the mapping ([Project Pitfalls §49](project-pitfalls.md#49-a-status-matrix-edit-re-sends-only-the-pairs-whose-own-mapping-changed)). The rule editor shows the three direction buttons on every status and priority row and never sends an empty direction.
- **Initial Creation Default (`isCreationDefault`)**: Exactly one mapping entry can be designated as `isCreationDefault: true`. When a new ticket is generated from a Jira issue, [`resolveJiraStatusToFresh`](../src/services/sync/statusPriorityMapping.ts) assigns this default initial status, ensuring proper ticket intake lifecycle without triggering premature workflow transitions. A row with `direction: 'FRESH_TO_JIRA'` is ignored as the creation default (the next default row that allows Jira → Freshworks is used, else the row of the issue's status); the editor disables **Set Default** on such a row and warns on a default row switched to that direction.

```json
[
  { "jiraStatus": "To Do", "freshStatus": 2, "isCreationDefault": true },
  { "jiraStatus": "In Progress", "freshStatus": 3, "isCreationDefault": false },
  { "jiraStatus": "Resolved", "freshStatus": 4, "isCreationDefault": false },
  { "jiraStatus": "Done", "freshStatus": 5, "isCreationDefault": false }
]
```

#### 3.5.1 Resolve and Close Fields (`freshResolveFields`, `freshBypassMandatoryOnResolve`)
A Freshservice instance can reject `{ "status": 4 }` with HTTP 400 (for example `Business Rules Violated - Resolution Note is required`). The queue does not retry 400, so the ticket stays open while the Jira issue is done. It checks such a rule again on every later update of the ticket, so a changed summary or priority is refused too while the ticket is Resolved or Closed and the field is empty. Two optional settings address this:

```json
{
  "freshResolveFields": [{ "field": "resolution_notes", "value": "Resolved in Jira {{jiraKey}}" }],
  "freshBypassMandatoryOnResolve": false
}
```

- **When they apply**: on the Jira-to-Freshworks update that sets status `4` (Resolved) or `5` (Closed), and on an update that writes other fields and no status while the ticket is in `4` or `5`, whoever closed it (JFSHD-218). An update that reopens the ticket is unchanged, and so is one of a ticket in another status; an update with nothing else to write is not sent for these fields alone. The ticket's status is read from Freshworks just before the write (one more request only when the run has not read the ticket yet and the rule has one of these settings). Creating a ticket directly in Resolved or Closed is not covered.
- **`freshResolveFields`** (at most 20 rows): `field` is a Freshworks field name classified like a field-mapping target (`resolution_notes` is a top-level field; `custom_fields.<name>` or an unknown name is a custom field; Freshdesk has no `resolution_notes`, so on Freshdesk use a custom field such as `cf_resolution`). `value` is fixed text; `{{jiraKey}}` is replaced with the Jira issue key. `status`, `subject`, `title` and `description` are rejected because the engine owns them.
- **Existing values are kept**: a field that already has a value in the ticket is not overwritten, so later updates send a field only while it is empty, and a field mapping that sets the same field in that update wins over the fixed value.
- **`freshBypassMandatoryOnResolve`**: sends `?bypass_mandatory=true` with those updates. Freshservice only; it needs an admin API key and skips mandatory fields and business rules. The editor shows the checkbox only for a Freshservice connection (or while none is chosen), and a save from the editor sends it off on Freshdesk.
- Required fields differ per instance, and business rules are only visible in the 400 response, so the fields to configure must be found by trying a resolve on the instance.
- Only codes `4` and `5` trigger these fields. A custom status listed in `freshClosedStatuses` ([3.5.4](#354-custom-closed-statuses-freshclosedstatuses)) does not.
- **Fields the product lacks**: a field only the other product has (`resolution_notes` on Freshdesk, `company_id` or `product_id` on Freshservice) is sent and the provider refuses the update that resolves or closes the ticket, and later updates of it. The rule editor warns about such a row ([4.4](#44-draft-preview-jql-test-and-warnings)); the save does not refuse it.

#### 3.5.2 Jira Transition Fields (`jiraTransitionFields`)
A Jira transition can open a screen with required fields (for example `resolution` on a Resolve transition); a transition sent without them fails with HTTP 400. These rows give the fields to send with the transition into a Jira status (stored as JSON in `jira_transition_fields`):

```json
{
  "jiraTransitionFields": [
    { "jiraStatus": "Done", "field": "resolution", "value": "Done" },
    { "jiraStatus": "Done", "field": "customfield_10116", "value": "Freshworks #{{freshId}}" }
  ]
}
```

- **When they apply**: whenever a Freshworks → Jira update or creation moves the issue into `jiraStatus` (case-insensitive): a status change, the initial status of a new issue and its post-create resume. A row also applies when a [transition path](#353-multi-step-jira-transitions-jiratransitionpaths) passes through that status. Sub-tasks are not covered (their transitions are unchanged, see [Sync Engine §12](sync-engine.md#12-subtask--task-sync)).
- **Only fields on the transition screen**: the engine reads the issue's transitions with their screen fields (`expand=transitions.fields`). A configured field that is not on the screen of the transition used is not sent; an update names it in its `UPDATE_ISSUE` log entry (`transition fields not on the Jira transition screen: …`).
- **Existing values are kept**: a field that already has a value on the issue (not `null`, `''` or `[]`) is not sent.
- **Value**: fixed text. `{{freshId}}` is replaced with the Freshworks ticket ID. A value that parses as a JSON object or array (after trimming, starting with `{` or `[`) is sent as is. Any other text is shaped by the field's schema on the screen:

  | Screen field schema | Sent |
  |---|---|
  | `resolution`, `priority`, `securitylevel`, `option`, `option-with-child`, `component`, `version`, or an array of any of these, when the screen lists `allowedValues` | the allowed value whose name, value or ID equals the text (case-insensitive), as `{ "id": "…" }` (`{ "value": … }` or `{ "name": … }` when it has no ID; in an array for array fields); no match: the field is not sent and the update log names it (`transition fields with a value the Jira transition screen does not allow: …`) |
  | `resolution`, `priority`, `securitylevel` without `allowedValues` | `{ "name": text }` |
  | `option`, `option-with-child` without `allowedValues` | `{ "value": text }` |
  | array of `option` / `string` (labels) / `component` or `version` without `allowedValues` | `[{ "value": text }]` / `[text]` / `[{ "name": text }]` |
  | `user` | `{ "accountId": text }` |
  | `number` | the number, or the text when it is not one |
  | `string` with a `…:textarea` custom type, or the `environment` field | the text as an ADF document |
  | anything else | the text |

- **Several transitions into one status** (for example a global *Completed* without a screen and a *Resolve* with a required resolution): transitions with a required screen field (without a default) that would stay empty are dropped, unless that drops all of them; then the transition whose screen holds the most configured fields wins; a tie keeps Jira's order.
- **Validation** (`POST /api/integrations`, `400`): at most 20 rows; each field once per status (case-insensitive); `jiraStatus` and `field` not blank and at most 255 characters, `field` a Jira field ID (`A–Z`, `a–z`, `0–9`, `_`, `.`, `-`); `value` not blank and at most 2000 characters. `status`, `summary`, `description`, `issuetype`, `project` and `comment` are rejected because the engine owns them.
- **Without a row or a path for the status** the transition works as before: the first transition whose destination status (else whose name) matches, without fields.
- **Echo**: the values a transition writes are not recorded as written by the hub. When the field is mapped Jira → Freshworks, the next Jira → Freshworks poll copies it to Freshworks once, the same as a change made by a workflow post-function; after that both sides are stable ([Project Pitfalls §30](project-pitfalls.md#30-jira-transitions-fields-paths-and-partial-chains)).

#### 3.5.3 Multi-step Jira Transitions (`jiraTransitionPaths`)
Some workflows have no direct transition between two statuses (To Do → Done only through In Progress). A path names the intermediate statuses to walk, in order (stored as JSON in `jira_transition_paths`):

```json
{
  "jiraTransitionPaths": [
    { "jiraStatus": "Done", "via": ["In Progress", "In Review"] }
  ]
}
```

- **Used only without a direct transition**: before every step the engine looks for a transition into `jiraStatus` and takes it when there is one. Otherwise it moves to the furthest intermediate status after the current one that a transition leads to directly (matched by the destination status name, never by the transition name), and looks again. An issue already in an intermediate status continues from there. At most `via.length + 1` transitions (three) are made.
- **Each step is a real transition**: its validators, conditions and post-functions run (for example an assignee set on *Start progress*), and the [transition fields](#352-jira-transition-fields-jiratransitionfields) configured for the intermediate status are sent with it.
- **No way on**: when no step can continue, an update writes the other fields and logs one `SKIPPED` entry `No Jira transition to status Done for KEY`, followed by ` (stopped at "In Progress" after 1 transition)` when steps were made and `; the Jira status stays "<current>" (Freshworks ticket #<id> status <code>)`; the job does not fail. The entry is written before the run's summary entry, so it is the run headline in **Activity logs** and carries the error hint. For a new issue the `SKIPPED` entry is `Initial status transition to "Done" is not available in the Jira workflow for KEY; …` and the issue keeps the status it reached. The dashboard's error hint for both opens **Status matrix → Jira transition paths**.
- **A chain that stops part way** (no further transition: the status reached is recorded as the Jira baseline and nothing is marked, since a retry cannot help; or an HTTP 400, 5xx, network error or 429 on a later step): the status reached is recorded as the Jira baseline, so the next Jira → Freshworks poll does not copy the intermediate status to Freshworks, and, for the errors, the pair is marked as having an unfinished transition (`pendingJiraTransition`; Synced issues shows it as pending work and offers no push from Jira meanwhile). The next Freshworks → Jira run of the pair (the retry, discovery, the active sweep or a rule **Resync**, which while the mark is set runs Freshworks → Jira like a scheduled check: nothing forced, the conflict policy applies to the other fields) finishes the chain into the status the ticket maps to at that moment, also under `JIRA_WINS` or when a post-function changed other Jira fields under `LAST_WINS`; without a mapped status the mark is only cleared. If someone moves the Jira issue to another status meanwhile, the mark is cleared instead. Under `LAST_WINS` that Jira move wins while the ticket still has the status the path was writing, even when a newer, unrelated Freshworks edit updates the issue; a Freshworks status changed after it, `FRESH_WINS` or a manual push from Freshworks write the Freshworks status. Until then a Jira → Freshworks run, even a forced one, does not copy the intermediate status (also when the status is mapped by a field mapping). The same holds for a new issue whose initial path stopped part way (`pendingPostCreate`). A 429 parks the job as usual, without using an attempt. For a new issue, an error on a later step (400, 5xx, network, 429) records the reached status the same way and the post-create resume continues from it; a missing transition is logged as above.
- **Validation** (`400`): at most 20 rows, one per target status (case-insensitive); `via` holds one or two names, which differ from each other and from the target; every name is not blank and at most 255 characters.
- Sub-tasks are not covered.

#### 3.5.4 Custom Closed Statuses (`freshClosedStatuses`)
Custom Freshworks status codes that the [linked-record sweep](polling.md#linked-record-checks) counts as closed, besides Resolved (`4`) and Closed (`5`) (stored as JSON in `fresh_closed_statuses`):

```json
{ "freshClosedStatuses": [6, 9000] }
```

- A pair is in the closed sweep group (and shown `CLOSED` on Synced issues) when its Freshworks ticket was last seen in `4`, `5` or one of these codes **and** its Jira issue in a status of the Done category. Closedness is never derived from status labels.
- That is all these codes do: `freshResolveFields` and `freshBypassMandatoryOnResolve` still apply only to `4` and `5`.
- **Validation** (`400`): integers of 6 or more (digit strings are accepted), at most 50; duplicates are removed and the list is stored sorted.

The three settings above are optional; an omitted property keeps the stored value on an edit, and `[]` clears it. They are exported and imported with the rule ([Migration](migration.md#sync-hub-exportimport)); an external import of a rule ([`POST /api/integrations/import/external`](api-reference.md#post-apiintegrationsimportexternal)) saves them empty, like `freshResolveFields`, also when it replaces an existing rule.

### 3.6 Priority Mappings (`priorityMappings`)
Modeled by [`PriorityMappingItem`](../src/types/index.ts).

- **Freshworks Priority Codes**: `1` (Low), `2` (Medium), `3` (High), `4` (Urgent).
- Maps textual Jira priorities (e.g., `Highest`, `High`, `Medium`, `Low`, `Lowest`) to numeric Freshworks priorities.
- `direction` per row works as for status mappings: `BIDIRECTIONAL` (also when unset), `JIRA_TO_FRESH` or `FRESH_TO_JIRA`. Without a row for the direction, Jira → Freshworks falls back to keywords (urgent/highest/blocker → `4`, high/critical → `3`, low/trivial → `1`, else `2`) and Freshworks → Jira to Low / Medium / High / Highest (Medium for other codes).
- **Editing the rows** re-sends the priority of an existing pair only where a row now maps the pair's recorded priority to something else, in the direction that reads that side. A priority without a row, for example after its row is removed, is not re-sent; use the rule's **Resync** to apply the built-in guess to existing pairs ([Project Pitfalls §49](project-pitfalls.md#49-a-status-matrix-edit-re-sends-only-the-pairs-whose-own-mapping-changed)). A field mapping that owns the priority follows its own change detection.

```json
[
  { "jiraPriority": "Lowest", "freshPriority": 1 },
  { "jiraPriority": "Low", "freshPriority": 1 },
  { "jiraPriority": "Medium", "freshPriority": 2 },
  { "jiraPriority": "High", "freshPriority": 3 },
  { "jiraPriority": "Highest", "freshPriority": 4 }
]
```

### 3.7 User & Assignee Synchronization (`userSync`)
Modeled by [`UserSyncConfig`](../src/types/index.ts).

```typescript
export interface UserSyncConfig {
  autoMapByEmail: boolean;
  userMappings: UserMappingItem[];
  fallbackJiraAccountId?: string;
  fallbackFreshUserId?: number;
}
```

1. **Explicit Mappings (`userMappings`)**: Checks if the user's `jiraAccountId` or `freshUserId` is explicitly registered in the mapping table.
2. **Dynamic Email Lookup (`autoMapByEmail`)**: If `autoMapByEmail` is `true`, the engine looks up a Freshworks agent by the Jira assignee's e-mail address (`freshClient.findAgentByEmail`). It applies only to Jira → Freshworks; Freshworks → Jira uses only `userMappings` and `fallbackJiraAccountId`. Jira Cloud often hides `emailAddress` for privacy; the lookup is then skipped and explicit `userMappings` are needed. It is off by default for new and imported rules (dashboard: **Features → Match Assignee by E-mail**); rules saved earlier keep their stored value. An explicit Assignee row in Field Mappings takes precedence over the whole resolver.
3. **Fallback Assignees**:
   - `fallbackFreshUserId`: Assigned in Freshworks when the Jira issue is unassigned or its assignee has no matching Freshworks account.
   - `fallbackJiraAccountId`: Assigned in Jira when the Freshworks ticket has no responder or its responder has no matching Jira account.
   - Fallbacks apply only to the assignee resolver; an Assignee field mapping and user fields of other field mappings use `userMappings` (and e-mail matching) but never a fallback.

In the wizard these are edited in Stage 2 under **User mappings** ([4](#4-setup-wizard-dashboard-ui)).
4. **Unassigning is not propagated**: if the source record has no assignee and no fallback is configured, the target's assignee is left unchanged; it is never cleared.
5. **Editing `userSync`** re-sends the assignee of an existing pair only where a user mapping (matched by account or agent id) now gives the pair's recorded assignee a different user, in the direction that reads that side. Changing a fallback user or `autoMapByEmail`, or removing a mapping, does not reassign existing pairs: it applies when the assignee itself changes, or through the rule's **Resync** ([Project Pitfalls §49](project-pitfalls.md#49-a-status-matrix-edit-re-sends-only-the-pairs-whose-own-mapping-changed)). A field mapping that owns the assignee follows its own change detection.

```json
{
  "autoMapByEmail": true,
  "fallbackJiraAccountId": "557058:c3029f64-...",
  "fallbackFreshUserId": 19000987654,
  "userMappings": [
    {
      "jiraAccountId": "557058:abc...",
      "jiraEmail": "alex@company.com",
      "freshUserId": 19000111222,
      "freshEmail": "alex@company.com"
    }
  ]
}
```

### 3.8 Trigger Filters (`triggerFilters`)
Modeled by [`TriggerFiltersConfig`](../src/types/index.ts) and evaluated in [`matchesTriggerFilters`](../src/services/sync/triggerFilters.ts). Configurable visually in Stage 3 of the Integration Wizard.

Trigger filters allow granular qualification inside the sync handler after polling enqueue, source hydration, and lock acquisition, before destination writes:
- `jiraFilters`: Conditions evaluated against incoming Jira issue data.
- `freshFilters`: Conditions evaluated against incoming Freshworks ticket data.

#### Scoped Structure (`all`, `newItems`, `synced`)
Filters support lifecycle scoping for both platforms (or a legacy flat array):
- `all`: Conditions evaluated for all tickets (both initial creation and subsequent updates).
- `newItems`: Conditions evaluated **only** when creating an initial link (`sync_links` entry does not exist).
- `synced`: Conditions evaluated **only** when updating an already-linked ticket.

Exception for `all` and `synced`: the run that completes a creation recovered after a lost response ignores the source side's filters (and `filterJiraJql`) once; see [Sync Engine → Trigger Filters](sync-engine.md#8-trigger-filters).

Only the filters of the side a change comes from are evaluated. The engine never adds a label or tag of its own on the other side: labels and tags are copied only by a field mapping between Jira `labels` and Freshworks `tags` ([3.13](#313-title-templates-comment-headers-and-labels--tags)), and only the items the source record holds that the rule's `labelTagFilter` lets through. A condition in `all` or `synced` therefore blocks updates from the other side for records created there, unless such a mapping happens to copy the qualifying label or tag; for two-way escalation keep the qualifying condition in `newItems` only. See [Sync Engine → Which side's filters apply](sync-engine.md#which-sides-filters-apply).

#### Condition Structure
| Field | Type | Description |
| :--- | :--- | :--- |
| `field` | string | Target field name (e.g., `labels`, `status`, `priority`, `components`, `thirdparty_vendor`). |
| `operator` | `'CONTAINS' \| 'NOT_CONTAINS' \| 'EQUALS' \| 'NOT_EQUALS' \| 'STARTS_WITH' \| 'IN' \| 'IS_EMPTY' \| 'IS_NOT_EMPTY'` | Evaluation operator. `NOT_CONTAINS` passes when no value contains the text (and when the field is empty); `IN` takes a comma-separated list and matches any item exactly; `IS_EMPTY` / `IS_NOT_EMPTY` ignore `value`. |
| `value` | string | Target value to test against (case-insensitive). |

#### Groups (AND / OR)
A scope list may also contain groups `{ "match": "ALL" | "ANY", "conditions": [...] }`. `ALL` requires every child to match, `ANY` at least one. The top-level list stays an implicit AND, and `all` is still combined with the scoped list by AND. A [field mapping condition](#34-dynamic-field-mappings-fieldmappings) uses the same condition and group nodes. Groups nest at most two levels (group → subgroup → conditions only). The API rejects deeper nesting, empty groups and unknown operators with `400`. Existing flat filters work unchanged.

```json
{
  "jiraFilters": {
    "newItems": [
      { "field": "labels", "operator": "CONTAINS", "value": "escalate" },
      {
        "match": "ANY",
        "conditions": [
          { "field": "status", "operator": "EQUALS", "value": "Open" },
          { "field": "priority", "operator": "IS_EMPTY", "value": "" }
        ]
      }
    ]
  }
}
```

This reads as `labels CONTAINS "escalate" AND (status EQUALS "Open" OR priority IS_EMPTY)`; the same text appears in skip reasons and the rule preview. In the wizard (Stage 3) filter rows are edited inline; "+ group" adds an `ANY` group, each group has an "all of / any of" selector, and subgroups go one level deep.

```json
{
  "jiraFilters": {
    "all": [
      { "field": "labels", "operator": "CONTAINS", "value": "freshservice-integration" }
    ],
    "newItems": [],
    "synced": []
  },
  "freshFilters": {
    "all": [],
    "newItems": [
      { "field": "status", "operator": "CONTAINS", "value": "Pending Third-Party" },
      { "field": "thirdparty_vendor", "operator": "CONTAINS", "value": "Acme Vendor" }
    ],
    "synced": [
      { "field": "thirdparty_vendor", "operator": "CONTAINS", "value": "Acme Vendor" }
    ]
  }
}
```

### 3.9 Subtask Synchronization & Remote Issue Linking

#### Subtask Sync (`subtaskSync`)
Modeled by [`SubtaskSyncConfig`](../src/types/index.ts).
- `enabled`: When `true`, Jira Sub-tasks mirror into Freshservice child Tasks, and Freshservice tasks mirror back into Jira subtasks ([`synced_tasks` table](../src/db/database.ts)).
- Sub-task sync is Freshservice only: Freshdesk has no ticket tasks. An enabled rule on a Freshdesk connection with it on is refused (`400`); a disabled rule can keep it. The rule editor hides the option for a Freshdesk connection, and a save from the editor turns it off there.
- `jiraSubtaskTypeName`: The Jira issue type name used when creating new subtasks (e.g., `"Sub-task"`).
- `direction`: Which children are mirrored: `BIDIRECTIONAL` (default; also when unset), `JIRA_TO_FRESH` (Jira sub-tasks to Freshservice tasks only) or `FRESH_TO_JIRA`. The rule's own `direction` still applies on top. Wizard: Stage 2, **Subtask direction**.

#### Remote Issue Linking (`issueLinking`)
Modeled by [`IssueLinkingConfig`](../src/types/index.ts).
- `syncRemoteLinks`: When `true`, automatically adds a clickable Jira Remote Web Link pointing directly to the Freshworks ticket URL (`https://<domain>/helpdesk/tickets/<id>` on Freshservice, `https://<domain>/a/tickets/<id>` on Freshdesk). The link's icon and application type follow the product of the Freshworks connection (`com.freshworks.freshservice` or `com.freshworks.freshdesk`); its `globalId`, name and title do not change.
- `freshCustomFieldForJiraLink`: Optional Freshworks custom field key (e.g., `cf_jira_link`) populated with the full URL to the Jira issue.
- `jiraCustomFieldForFreshLink`: Accepted and stored, but nothing in the engine writes it ([Project Pitfalls §32](project-pitfalls.md#32-rule-editor-warnings-mirror-runtime-rules)), so the wizard does not offer it; a rule saved from the wizard keeps a stored value. To keep the Freshworks ticket id on the Jira issue, use `jiraCustomFieldForTicketId` ([3.10](#310-reciprocal-custom-field-keys)).

### 3.10 Reciprocal Custom Field Keys
- `jiraCustomFieldForTicketId`: Jira custom field key (e.g., `customfield_10185`) that stores the integer ID of the linked Freshworks ticket.
- `freshCustomFieldForIssueKey`: Freshworks custom field key (e.g., `jira_issue_key` or `cf_jira_key`) that stores the string key of the linked Jira issue (e.g., `"SD-104"`).

### 3.11 Query Filters
- `filterJiraJql`: Evaluated by the sync handler through Jira `/jql/match`, including when migration invokes the handler. It does not replace the migration search query; pass `query` to select migration candidates. Edited in Stage 3 of the wizard (**Jira JQL filter**) and checked there with **Test JQL** ([4.4](#44-draft-preview-jql-test-and-warnings)); an empty value means no JQL filter.
- Freshworks-side qualification: use `triggerFilters.freshFilters` to qualify sync events and the migration request `query` to select backfill candidates. The former `filterFreshCondition` property was removed; old exports that still contain it import fine (the key is dropped).

---

### 3.12 Operating Schedule & Reconciliation

| Field | Default | Behavior |
|---|---|---|
| `scheduleTimezone` | Unset (UTC) | IANA time zone the schedule is evaluated in (`Europe/Kyiv`, `America/New_York`, `UTC`). Fixed offsets such as `+02:00` are rejected. A name that differs from the runtime's only in letter case is stored in the runtime's case (`utc` → `UTC`, `america/new_york` → `America/New_York`); other names, such as the alias `Europe/Kyiv` (which the runtime resolves to `Europe/Kiev`), are stored exactly as written, letter case included. Days, hours and holidays are all wall-clock values in this zone, so daylight saving time needs no edits. A stored name the runtime no longer knows is evaluated as UTC, and every save of that rule (the editor, the enable switch, a native import of its export) returns `400` until the zone is corrected or cleared. |
| `workingDays` | Unset | Weekdays the rule runs on, `0` = Sunday … `6` = Saturday (at least one; duplicates are removed and the days stored sorted). When set it replaces `workingOnWeekends`. |
| `workingOnWeekends` | `true` | Read only while `workingDays` is unset: `false` means Monday–Friday, `true` every day. |
| `holidayDates` | Unset | Up to 366 `YYYY-MM-DD` dates (stored deduplicated and sorted) on which the rule does not run: the whole local day in `scheduleTimezone`, 00:00–24:00. |
| `workingHoursFrom`, `workingHoursTo` | Unset | Local `HH:mm` window, start inclusive and end exclusive. Both values are needed; overnight windows such as `22:00`–`06:00` are supported; equal values mean no hour restriction (working days and holidays still apply). |
| `resyncChecks` | `false` | Sweep active linked pairs every cycle, whatever `linkedSweep.activeIntervalMinutes` says. Closed pairs keep their own interval. |
| `linkedSweep` | Active: enabled, 15 min. Closed: enabled, 1440 min | Linked-record sweep per group: `activeEnabled`, `activeIntervalMinutes`, `closedEnabled`, `closedIntervalMinutes` (1–10080 minutes). A pair is closed when the Freshworks ticket is Resolved/Closed or in one of the rule's `freshClosedStatuses` ([3.5.4](#354-custom-closed-statuses-freshclosedstatuses)) and the Jira issue is in a Done status; see [Scheduled Synchronization](polling.md#linked-record-checks). In the wizard: "Re-check linked tickets"; "Every check" for active tickets sets `resyncChecks`. |
| `pollingIntervalSeconds` | `120` | Discovery interval in seconds; API accepts integers 30–86400. Omitted edits preserve the stored value. |

An instant is inside the schedule when its local day (in `scheduleTimezone`) is a working day and not a holiday and its local time is inside the window. The day of the instant decides, also for an overnight window: with Monday–Friday and `22:00`–`06:00`, Friday 22:00–24:00 runs, Saturday 00:00–06:00 does not, and Monday 00:00–06:00 does. On a daylight saving day the window follows the wall clock: it is an hour shorter when the clocks spring forward inside it (a start in the skipped hour moves to the end of the gap) and an hour longer when a repeated hour falls inside it (both occurrences count). See [Sync Engine §16](sync-engine.md#16-operating-schedule--reconciliation) for the next-window computation and reason texts.

Outside the operating window, `ScheduleDeferredError` causes the queue to postpone the job until the next allowed time without consuming a retry attempt. Manual sync and historical migration bypass schedule checks. Rule enablement, direction, and trigger filters still apply (trigger filters except for the run that completes a recovered creation, see [Project Pitfalls §5](project-pitfalls.md#5-creation-snapshots-and-recovery)).

See [Scheduled Synchronization](polling.md) for automatic discovery, checkpoints, and linked-record sweeps. Initial activation picks up recent changes; historical backfill remains a separate migration action.

`POST /api/integrations/:id/resync` explicitly scans existing links using the conflict policy to choose a source. It answers with `{ total, queued, alreadyQueued }` when one `RESYNC_LINK` job per link is queued in the `RESYNC` queue tier, without waiting for the jobs (after manual and discovery work, before linked-record sweeps). See [Sync Engine](sync-engine.md#16-operating-schedule--reconciliation).

`POST /api/integrations/:id/poll` (the **Poll now** button of a rule row) runs the rule's next discovery cycle now instead of after `pollingIntervalSeconds`. Unlike manual sync it does not bypass the operating window: outside it the request returns 409 with the next window, and so it does for a disabled rule, missing connections or one that cannot be read, a rate-limited site, the maintenance pause or a maintenance window that holds the rule. See [Scheduled Synchronization](polling.md#poll-now).

**Check settings.** A rule can go out of date without an edit: a status, field, option, user, agent or group it names is removed or deactivated in Jira or Freshworks. **Check settings** on a rule in **Sync rules** shows the result of the last comparison and the lists it read; **Check now** runs it again ([`POST /api/integrations/:id/metadata-check`](api-reference.md#post-apiintegrationsidmetadata-check)). The server also checks each enabled rule about once a day, one rule per minute; a rule that maintenance holds is not checked until it ends. The check only reads. A list that could not be read is shown as not checked and proves nothing. An enabled rule with findings appears in the Inbox under **Settings to review**, turns health to `degraded`, and the Overview calls it an outdated rule. Sync goes on as before. To end a finding, edit the rule, or fix the cause in Jira or Freshworks; there is no dismiss. Not everything is compared, for example default values, filter values, JQL and newly required Jira fields ([Project Pitfalls §53](project-pitfalls.md#53-a-settings-check-reports-only-what-a-catalogue-proved)). The two statuses of `remoteDeleteClose` ([3.16](#316-deleted-records-and-comments)) are compared too (**Status after a deletion**). Enabled rules are checked again after the upgrade to this version.

### 3.13 Title Templates, Comment Headers and Labels ⟷ Tags

Three optional settings (JFSHD-110), each stored as JSON in its own column (`title_templates`, `comment_header_templates`, `label_tag_filter`). Absent means the behaviour before they existed, except the labels ⟷ tags merge, which applies to every labels ⟷ tags mapping. In `POST /api/integrations` an omitted setting keeps the stored value and `null` removes it ([API Reference](api-reference.md#post-apiintegrations)). Edited in Stage 2 of the wizard, panel **Formatting** ([§4](#4-setup-wizard-dashboard-ui)). Placeholders are rendered by `renderTemplate` ([`src/services/sync/textTemplate.ts`](../src/services/sync/textTemplate.ts)) in one pass: a value is inserted as plain text and never expanded again, so a title that contains `{{jiraKey}}` stays as it is.

#### Title templates (`titleTemplates`)

```typescript
titleTemplates?: { freshSubject?: string; jiraSummary?: string };
```

| Key | Used when | Placeholders | Example |
|---|---|---|---|
| `freshSubject` | Jira → Freshworks creates a Freshworks ticket | `{{summary}}` (required, exactly once), `{{jiraKey}}` | `[{{jiraKey}}] {{summary}}` → `[IT-42] Printer offline` |
| `jiraSummary` | Freshworks → Jira creates a Jira issue | `{{subject}}` (required, exactly once), `{{freshId}}` | `[FS-#{{freshId}}] {{subject}}` → `[FS-#1234] Printer offline` |

- The title placeholder holds the title the create would use without a template: the mapped value when a field mapping owns the subject or summary, otherwise the source title. The rendered title is trimmed. A rendered Jira summary longer than 255 characters is cut by shortening the subject part; the prefix and suffix are kept.
- **Create only.** Later updates copy the plain title and never add the template again, so the prefix disappears from the created record at the next title change on the source side, or at a forced sync (**Resync**, a push) from it. Only the id of the counterpart is available, because the record being created has no id before the create call.
- **Removed when copied back.** When the title of a created record is copied to the other side on an update of the pair (Freshworks subject → Jira summary for `freshSubject`, Jira summary → Freshworks subject for `jiraSummary`), the prefix and suffix rendered with **this pair's** id are removed first: an agent's edit of `[IT-42] Printer offline` to `[IT-42] Printer offline in room 4` reaches Jira as `Printer offline in room 4`. Only that exact affix is removed, once, and only when it is at both ends (outer spaces a provider trimmed are tolerated); a title with another record's affix (`[IT-41] …`) is copied unchanged, and so is a title that is only the affix (an empty title is never written).
- Changing or removing a template renders nothing again: stored titles, snapshots and checksums are never rewritten. The removal on copy-back always uses the rule's **current** template, so after a change or removal the affix of records created earlier is no longer removed, and an edit of such a title reaches the other side with it.
- Validation: at most 255 characters, a single line, only the placeholders of the key, the title placeholder exactly once, no `[###` (the start of the sync's own markers). A blank template is unset.

#### Comment headers (`commentHeaderTemplates`)

```typescript
commentHeaderTemplates?: { freshNote?: string | false; jiraComment?: string | false };
```

| Key | Header of | Absent | `false` |
|---|---|---|---|
| `freshNote` | Freshworks notes written from Jira comments | `[Jira \| {{author}}]:` | no header |
| `jiraComment` | Jira comments written from Freshworks notes | `[Freshworks \| {{author}}]:` | no header paragraph |

- Placeholders: `{{author}}` (Jira: the author's display name, else `Jira User`; Freshworks: `from_email` of an incoming conversation, the agent's or requester's name for an agent's conversation, else `from_email`, else `Freshworks User`; on Freshservice the name lookup needs an account-level admin role on the connection's agent), `{{timestamp}}` (when the source comment was created, in UTC, `YYYY-MM-DD HH:mm UTC`; empty when unknown), `{{jiraKey}}` and `{{freshId}}` (the pair's records). The defaults write exactly the headers of earlier versions.
- The header stays bold: in Freshworks `<strong>…</strong><br/>` with the whole rendered text HTML-escaped (neither the template nor a value can add markup), in Jira a paragraph of its own with one bold text. A header that renders empty is left out.
- A changed template applies to new copies. An existing copy gets the new header only when its source comment is edited, because the header is not part of the comment hash; changing the template never edits copies by itself.
- Validation: not blank, at most 200 characters, one line, only the four placeholders, no `[###`.

#### Labels ⟷ tags filter (`labelTagFilter`)

```typescript
labelTagFilter?: { mode: 'ALLOW' | 'DENY'; patterns: string[] };
```

- `ALLOW` syncs only the items that match a pattern; `DENY` syncs every item except those that match. `patterns`: 1–50, each trimmed, not blank, at most 100 characters. A pattern matches the whole item, ignoring case; `*` matches any run of characters (`sync-*` matches `SYNC-hr`, not `pre-sync-hr`).
- It applies to the source items of each direction (Jira labels in Jira → Freshworks, Freshworks tags in Freshworks → Jira), before the mapping's `valueMapping`, and only to field mappings between Jira `labels` (or `fields.labels`) and Freshworks `tags`. Without such a mapping it does nothing (the wizard warns).
- Items the filter keeps out are never copied and never removed on the other side. The Bug escalation template ([4.1](#41-rule-templates)) uses `DENY` for its two routing items, so `jira-escalation` stays in Freshworks and `freshworks-escalation` in Jira.
- Adding, changing or removing the filter changes the rule's mapping signature (`@labelTagFilter`): each existing pair has its labels or tags written once at its next sync, adding the items the new filter lets through and removing nothing. Rules without a filter are not affected by the upgrade.

#### Labels ⟷ tags merge

Every field mapping between Jira labels and Freshworks tags merges, with or without a filter ([`src/services/sync/labelTagMerge.ts`](../src/services/sync/labelTagMerge.ts)):

- **Create**: the new record gets the source's items after the filter and the value mapping.
- **Update** (when the field is due: its source changed, a forced sync, or the mapping or filter changed): the target's current list is read before any write, and only the difference since the last sync is applied. Source items added since then (filtered and value-mapped) are appended; items removed from the source since then are removed from the target; every other target item stays, in its order. Without a usable previous source value (no baseline, a forced sync such as **Resync** or a push, a changed mapping or filter) nothing is removed and the target gets the union. The result is written only when it differs from the target as a set (order and repetitions are ignored).
- Labels or tags that exist only on the target, for example a routing tag added by a Freshworks automation, are therefore never removed by the sync.

### 3.14 Config Slug (`slug`)

An optional stable identifier of the rule for [declarative apply](api-reference.md#post-apiintegrationsapply) (JFSHD-165), which updates the rule whose slug matches a rule of its file ([Migration Guide](migration.md#declarative-apply-config-as-code)). Stored in the column `slug`; absent means none.

- Format: 1–64 lowercase letters, digits and hyphens, starting and ending with a letter or digit (`itsm-incidents`). Uppercase is refused (`400`), never lowercased.
- Unique across rules (a partial unique index, and a `409` naming the rule that has it). In `POST /api/integrations` an omitted `slug` keeps the stored one and `null` or a blank string removes it.
- It is the rule's identity, not part of its configuration: a restore of an earlier version ([4.5](#45-change-notes-and-rule-history)) and an external import that replaces the rule keep the current slug, and **Duplicate** ([4.3](#43-duplicate-and-unsaved-changes)) does not copy it. A native import keeps the slugs of its file and is refused when a stored rule already has one of them.

### 3.15 Folders and Rule Tags

Each rule can have one **folder** (one level, no nesting) and several **rule tags**, to find rules on the **Sync rules** page when there are many (JFSHD-179). They organize the page and nothing else.

- **Folder.** Stored in `integrations.folder_id` with the folder in [`rule_folders`](database.md#317-rule_folders). A name is trimmed, Unicode NFC, every run of white space becomes one space, and the letter case is kept; 1 to 64 characters, no control characters. Names are unique without regard to letter case (`Production` and `production` are one folder; the stored key is the lower-case name). A rename that changes only the letter case is allowed.
- **Rule tags.** Stored in `integrations.org_tags` as a JSON array. A tag is normalized like a folder name and then lower-cased (`Prod` and `prod` are one tag); 1 to 32 characters, no commas (the dashboard splits input on them) and no control characters. A rule's tags are kept once each, sorted by code point, at most 20 per rule.
- **Not a rule setting.** Folder and tags are not on `IntegrationRule`: a rule save never touches them, a [revision](#45-change-notes-and-rule-history) never contains them, a restore never changes them, and the sync, polling, the queue and the mapping never read them. They are not Jira labels and not Freshworks tags, and nothing is written to Jira or Freshworks.
- **Organizing changes nothing else.** Setting a folder or tags (`PUT /api/integrations/:id/organization`, the **Folder and tags** dialog) does not change the rule's configuration, `updatedAt`, revision number, queue jobs, checkpoints, links, which rule owns a record, or the position in the rule list. It runs none of the guards of a rule save, so it also works on a rule whose save would be refused and on an unreadable rule row. Folders are managed with `POST`, `PUT` and `DELETE /api/rule-folders`; deleting a folder moves its rules to no folder and keeps their settings, tags, links, history and on/off state.
- **Saving a rule** from the editor sends `organization: { folderId, tags }` beside the rule, written in the rule's transaction; a post without it (the enable switch) keeps the stored folder and tags. **Duplicate** keeps the source's folder and tags, a new rule starts in the folder selected on the page, and an external import that replaces a rule keeps its folder and tags.
- **Export, import and apply.** An export writes `organization: { folder, tags }` for every rule, the folder by name. An import creates or finds the folder by name (without regard to case) and sets the tags; a file without `organization` (made before this feature) imports the rule with no folder and no tags. [Declarative apply](api-reference.md#post-apiintegrationsapply) sets exactly the folder and tags of a rule that has `organization`, and leaves the stored ones when the rule has none, so an older file does not strip folders. A folder or tag difference is listed in the apply plan as **Folder** and **Rule tags**.
- **Audit.** Changes are in **Activity logs → Admin changes** ([GET /api/audit/admin](api-reference.md#get-apiauditadmin)): `integration.organize`, `rule_folder.create`, `rule_folder.rename`, `rule_folder.delete`, and `organizationChanged` on an `integration.save`. Folders and tags that an import or an apply sets (and folders they create) are recorded only in that request's `integration.import` or `integration.apply` entry.
- **Filters are not access control.** The folder bar, the tag filter and the search (which also matches folder names and tags) change what the page shows. Every administrator sees and can change every rule.

### 3.16 Deleted Records and Comments

Two settings say what the rule does about deletions (JFSHD-114); how they work is in [Sync Engine §20](sync-engine.md#20-deleted-records-and-comments).

| `onRemoteDelete` | A record of a pair is deleted |
|---|---|
| `MARK_MISSING` (default) | The pair is marked as missing a record and left out of sweeps. Nothing is written. |
| `ADD_INTERNAL_NOTE` | Also one internal note on the other record. |
| `CLOSE_COUNTERPART` | Also the other record is moved to a configured status, with the internal note when `addNote` is on. |

- **`remoteDeleteClose`** (`CLOSE_COUNTERPART` only; dropped with another policy): `jiraStatus`, the Jira status name for the issue of a deleted ticket (not blank, at most 255 characters); `freshStatus`, the Freshworks status code for the ticket of a deleted issue (a positive integer; a digit string is accepted); `addNote`, default `false`.
- **Required statuses** (`400`): `freshStatus` unless the rule is `FRESH_TO_JIRA`, and `jiraStatus` unless it is `JIRA_TO_FRESH`, also for a disabled rule.
- **`onCommentDelete`:** `IGNORE` (default) keeps the copy of a deleted comment or note. `MARK_DELETED` replaces its text with `[Original comment deleted]`. A Jira comment that is only hidden from the sync account keeps its copy.
- **Linked-record checks:** a policy that could not run yet (the rule was off, the Jira project could not be browsed, the job failed) is tried again by the [linked-record checks](polling.md#linked-record-checks), so leave at least one of them on.
- **Stopping a policy:** save the rule with `MARK_MISSING` to cancel the policies that still wait. Switching the rule off only holds them: they run after it is on again.

The defaults are stored and returned as absent. In `POST /api/integrations` an omitted key keeps the stored value, and a `remoteDeleteClose` that is sent replaces the stored one as a whole; send the default to reset a setting. An export carries the settings. An imported rule arrives disabled, and enabling it runs the check of the statuses. Columns: `on_remote_delete`, `remote_delete_close` (JSON), `on_comment_delete`.

---

## 4. Setup Wizard (Dashboard UI)

The web dashboard UI includes an interactive 6-stage setup modal ([`public/index.html`](../public/index.html), code in [`src/web/parts/wizard/`](../src/web/parts/wizard)) to configure integration rules without manual JSON authoring:

```
┌────────────────────────────────────────────────────────────────────────────────────────────┐
│                               Integration Rule Setup Wizard                                │
├───────────────┬──────────────┬───────────────┬───────────────┬────────────────┬────────────┤
│ 1. General    │ 2. Features  │ 3. Filters    │ 4. Statuses   │ 5. Priorities  │ 6. Fields  │
└───────────────┴──────────────┴───────────────┴───────────────┴────────────────┴────────────┘
```

1. **Stage 1 — General & Direction**: Choose the **Jira connection** and the **Freshworks connection** (create them first on the **Connections** tab; the project, issue type, status, priority, user and field pickers load their options from the selected connections and reload when the selection changes). Then configure rule name, the optional **Config slug** below it ([3.14](#314-config-slug-slug); a value that does not fit the format is marked under the input, a blank one removes the slug, and a save refused for the slug opens this stage), target Jira Project Key (e.g., `IT`), Jira Issue Type (e.g., `Incident`), sync direction (`BIDIRECTIONAL`, `JIRA_TO_FRESH`, `FRESH_TO_JIRA`), and conflict resolution strategy (`LAST_WINS`, `JIRA_WINS`, `FRESH_WINS`). The **Folder** select and the **Rule tags** field ([3.15](#315-folders-and-rule-tags)) organize the rule on the Sync rules page; they are not rule settings (a new rule starts in the folder selected on the page). Wizard labels name the platform of the selected Freshworks connection (Freshservice or Freshdesk). The Freshworks ticket type list comes from that connection's `ticket_type` field; only Freshservice falls back to `Incident` / `Service Request` while metadata is unavailable. A saved type the connection does not offer stays selected but is marked as not available, with a warning. Switching from one Freshworks connection to another clears the ticket type, department, group, company, product and workspace, because they belong to one instance; assigning a first connection to a rule keeps them. The department picker is shown except on Freshdesk. A **Freshservice Workspace** select (`wizard-fresh-workspace`) is shown on a Freshservice connection; its empty option reads `Primary workspace (<name>)`, `Primary workspace` until the list is loaded. Choosing a workspace clears the group (groups belong to a workspace) and reloads the fields, ticket types, groups and statuses of that workspace; an answer for another workspace is dropped. For an agent that may not list workspaces it offers only the empty option and the stored one. On Freshdesk the editor offers a **Company** (new tickets of that company only; a ticket created from Jira gets the company of its requester) and, when the account lists products, a **Product** (new tickets of that product only, also set on tickets created from Jira). The **Operating schedule** block ([3.12](#312-operating-schedule--reconciliation)) holds a searchable time zone field (IANA names, UTC by default), Monday–Sunday toggles for the working days (at least one stays on; `workingOnWeekends` is saved as true when Saturday or Sunday is on, and `workingDays` as `null` when the toggles equal what `workingOnWeekends` alone gives, Monday–Friday or every day, so such a rule stores no list and keeps its `Weekend execution disabled` reason), the working hours, a date input that adds holidays as removable chips, and a live preview of the current local time in that zone with the rule's state now (**Active** or **Paused until …**), computed by the same `isWithinSchedule` the server uses.
2. **Stage 2 — Features, Subtasks & Linking**: Toggle synchronization for public comments, file attachments, Jira clickable remote web links, e-mail matching of assignees, and subtask-to-task mirroring with the Jira subtask type name and the **Subtask direction** (`subtaskSync.direction`). At the top, the collapsed **Data visibility** card holds the report of [3.3](#33-feature-flags--toggles): it says whether it shows the unsaved draft, the rule as saved or a new rule, follows the form at once, and each cell has buttons that lead to the options deciding it. **Data visibility** on a rule row of Sync rules opens the editor on the open report. The card **Deleted records and comments** edits the settings of [3.16](#316-deleted-records-and-comments): **Close the other record** shows the status for each side the direction can close and **Also add an internal note**, and a save without a needed status is stopped and opens this stage. Three collapsed panels hold the rest:
   - **User mappings** edits `userSync.userMappings` ([3.7](#37-user--assignee-synchronization-usersync)) and the two fallbacks. The Jira inputs suggest the project's assignable users (`GET /api/jira/project/:key/details`, one page of 100; a note says when the page was full) and the Freshworks inputs the connection's agents (`GET /api/fresh/metadata`); any account or agent id can still be typed. Picking a user or agent stores its name and e-mail with the row (`jiraDisplayName`, `jiraEmail`, `freshName`, `freshEmail`); an id outside the loaded list drops the ones of the previous account, because the e-mails also match users. The save leaves out rows blank on both sides and sends agent ids as numbers; a half-filled row is sent so the server names what is missing.
   - **Advanced** edits `syncInternalNotes`, `syncInlineImages`, `syncOnlyPublicAttachments`, `pairingCommentEnabled` and the cross-reference fields `jiraCustomFieldForTicketId`, `freshCustomFieldForIssueKey` and `issueLinking.freshCustomFieldForJiraLink` ([3.9](#39-subtask-synchronization--remote-issue-linking), [3.10](#310-reciprocal-custom-field-keys)), whose inputs suggest the custom fields of the selected connections. A rule opened without `pairingCommentEnabled`, `syncOnlyPublicAttachments` or `subtaskSync.direction` shows the value the engine reads it as (on, off, both directions); saving it stores that value.
   - **Formatting** edits the settings of [3.13](#313-title-templates-comment-headers-and-labels--tags): the two create-only title templates (empty means the plain title), the two comment headers (**Default**, **No header** or **Custom**; Custom starts from the default text) and the labels ⟷ tags filter (**Off**, **Only sync matching**, **Exclude matching**, with up to 50 patterns). The save trims the templates and patterns, drops blank patterns and patterns repeated in another case, and sends `null` for a setting that is off or empty, so turning it off in the wizard removes it from the rule; **Off** keeps the typed patterns in the form. A rejected save that names one of these settings opens this stage.
3. **Stage 3 — Trigger Filters**: Above the filter columns, the optional **Jira JQL filter** (`filterJiraJql`, [3.11](#311-query-filters)) with **Test JQL** ([4.4](#44-draft-preview-jql-test-and-warnings)). It is combined with the Jira trigger filters by AND: Jira checks it, one request per issue, only after the trigger filters match, for new and synced issues of the Jira → Freshworks direction; Freshworks tickets are never checked against it. Then define dual-column qualification criteria for Jira (left) and Freshworks (right) partitioned into `ALL`, `NEW items`, and `SYNCED items` lifecycle scopes, with optional AND/OR groups.
4. **Stage 4 — Status Mapping Matrix**: Dynamic row builder pairing Jira statuses (dropdown with project statuses) with Freshworks statuses (the connection's statuses, custom ones included, as `N - Name`; the defaults `2 - Open` to `5 - Closed` while they cannot be loaded; **+ Custom** types a code). Each row has three direction buttons (Freshworks → Jira only, both, Jira → Freshworks only; see [3.5](#35-status-mappings-statusmappings)) and a **"Set Default"** toggle to designate the initial creation status, disabled on a Freshworks → Jira only row. Below the matrix: a **"Fields on resolve / close"** block edits `freshResolveFields` and the **"Bypass mandatory fields"** checkbox (see [3.5.1](#351-resolve-and-close-fields-freshresolvefields-freshbypassmandatoryonresolve)); **"Custom statuses counted as closed (linked sweep)"** ticks the connection's custom statuses or adds a code (`freshClosedStatuses`, [3.5.4](#354-custom-closed-statuses-freshclosedstatuses)); **"Jira transition fields"** (Jira status, field ID, value; [3.5.2](#352-jira-transition-fields-jiratransitionfields)) and **"Jira transition paths"** (target status, first through, then through; [3.5.3](#353-multi-step-jira-transitions-jiratransitionpaths)), whose status inputs suggest the project's statuses and accept any name. The add buttons stop at the API limits (20 rows, 50 codes). A save rejected for one of these lists, or for the status mappings, opens this stage (priority mappings open Stage 5).
5. **Stage 5 — Priority Mapping Matrix**: Define mappings between Jira priority names (dropdown with project priorities) and Freshworks priority numbers (`1: Low`, `2: Medium`, `3: High`, `4: Urgent`), each row with the same three direction buttons as the status rows.
6. **Stage 6 — Field Mappings**: Map standard and custom fields (e.g., `summary` ⟷ `subject`, `description` ⟷ `description`, `customfield_10010` ⟷ `cf_asset_tag`) along with individual sync direction controls (`↔`, `→`, `←`). In a row's settings (gear), the **Option value mappings** inputs suggest the Jira field's allowed values from the issue type's create screen (`GET /api/jira/createmeta` `options`; fields not on that screen list none) and the Freshworks field's choices (`GET /api/fresh/metadata` `fieldOptions`; a group, department, company, product, status, priority, source, urgency or impact as `Name (ID: 12)`), and accept any other value. A typed value that is not one of the loaded options gets an amber border. While both sides list options, the options of the side the mapping writes from that no row maps and that have no option of the same name on the other side (case ignored) are listed in amber; selecting one adds a row for it. For a group, department, company, product, status, priority, source, urgency or impact a choice of the same name is not enough, so every option without a row is listed. The same settings have a **Condition** section with one block for each direction the row and the rule sync, edited as the trigger filter tree. A condition for a direction that the rule no longer syncs is kept and shown there as not used. A row with a condition shows a **Conditional** badge with the condition. The rows are numbered and can be moved up and down, because the order decides which row writes a field. The **Diagram** view below also shows the condition of a row.

Stages 4–6 also offer a **Diagram** view beside the table. It answers what a value or field of one side becomes on the other on create and on update, which row decides it, and where a built-in rule applies because there is no row; selecting a value gives this in words. It follows the unsaved form and never saves or sends anything. The other settings of Stage 4 (fields on resolve / close, closed statuses, transition fields and paths) are in the table view only. It does not show trigger filters, conflict policy or whether Jira offers a transition; check one real record with **Preview draft** ([4.4](#44-draft-preview-jql-test-and-warnings)).

Stage 2 and the tables of stages 4–6 show the editor's warnings at the top, and the footer has **Preview draft** next to Save; see [4.4](#44-draft-preview-jql-test-and-warnings). The footer's optional **Change note** is saved with the rule's new version; see [4.5](#45-change-notes-and-rule-history).

### 4.1 Rule templates

A new rule (not an edited one or a copy of one) can start from a template in Stage 1 (`GET /api/integrations/templates`, [`src/services/setup/ruleTemplates.ts`](../src/services/setup/ruleTemplates.ts)):

| Template | Direction | Jira issue type (first the project offers) | Freshworks type | Trigger filters |
|---|---|---|---|---|
| ITSM incident | `BIDIRECTIONAL` | Incident, `[System] Incident`, Task | Incident | none |
| Service request | `FRESH_TO_JIRA` | Service Request, `[System] Service request`, Task | Service Request | none |
| Bug escalation | `BIDIRECTIONAL` | Bug | Incident | new Freshworks tickets tagged `jira-escalation`; new Jira issues labelled `freshworks-escalation`. Also maps labels ⟷ tags both ways with the filter `DENY` `jira-escalation`, `freshworks-escalation`, so the routing items stay on their own side |

The Service request template is offered only for a Freshservice connection (or before a connection is chosen; its ticket type and one-way reason are Freshservice concepts), so a template may carry `platforms`; absent, it is offered for both products. On a Freshdesk connection a template sets its ticket type only when the connection's ticket types include it, otherwise the type already in the form is kept.

Applying a template overwrites direction, conflict policy, comment/attachment flags, status, priority and field mappings, trigger filters and the labels ⟷ tags filter (turned off when the template has none), and sets the template's Jira issue type (the first candidate the project offers) and Freshworks ticket type (after a confirmation if those sections were edited; it names a type it changes); name, connections, project, department, group and schedule are kept. Templates map only To Do / In Progress / Done, because not every Jira workflow has a Closed status; Freshworks `5` falls back to Done only on a creation; an update leaves a ticket moved to `5` alone, because templates have no Closed row. The Service request template is one-way because Freshservice cannot create Service Requests (see `freshTicketType` in [3.3](#33-feature-flags--toggles)). An ITSM incident rule without filters syncs every new record of its type in both directions — add filters before enabling if that is too broad.

### 4.2 Auto-map

The **Auto-map** button (Stages 4–6) needs both connections, the project key and the issue type. It calls `POST /api/integrations/auto-map` ([`src/services/setup/autoMapping.ts`](../src/services/setup/autoMapping.ts)) and **adds only missing rows**: a field row is skipped when its Jira or Freshworks field is already mapped, a status or priority row when its Jira name is already mapped, and a suggested creation default is kept only if no row is the default yet. Added rows show an `auto` badge (hover for the reason); skipped items are listed under **Not auto-mapped** in Stage 6. Nothing is saved until **Save**.

- **Fields**: Jira custom fields on the issue type's create screen are paired with Freshworks custom fields whose names match uniquely after normalisation (case, accents, punctuation, `cf_` prefix). Only type pairs the engine writes correctly are proposed:

  | Jira | Freshworks | Direction |
  |---|---|---|
  | single-line text | `custom_text` | rule direction |
  | number | `custom_number`, `custom_decimal` | rule direction |
  | paragraph | `custom_paragraph` | rule direction (both ways is lossy: Jira formatting and images become text, [§9](project-pitfalls.md#9-freshworks--jira-field-values-are-shaped-by-the-jira-field-schema)) |
  | date | `custom_date` | rule direction |
  | single select | `custom_dropdown` | rule direction |
  | multi select | `custom_multi_select` (Freshdesk), `custom_multi_select_dropdown` (Freshservice) | rule direction |
  | multi select | `custom_dropdown` | Freshworks → Jira only (skipped for `JIRA_TO_FRESH` rules) |
  | anything else (date-time, user, cascading) | — | skipped, map manually |

  Freshworks → Jira values are shaped by the Jira field type (an option as `{ id }`, a paragraph as ADF, a date as `YYYY-MM-DD`), and Jira → Freshworks writes a paragraph as plain text. A multi select paired with a Freshworks dropdown is not proposed Jira → Freshworks because its list would be written into one dropdown; see [Project Pitfalls §9](project-pitfalls.md#9-freshworks--jira-field-values-are-shaped-by-the-jira-field-schema).
- **Option values**: Jira select options are matched to Freshworks dropdown choices by normalised name; a `valueMapping` row is added only when the spellings differ beyond case. Unmatched options are listed as skipped (they would pass through unchanged; Freshworks → Jira then skips a choice that matches no Jira option).
- **Statuses**: a Jira status whose name equals the label of a Freshworks status of the connection after normalisation (custom statuses included; Freshdesk's agent label) maps to that code, so a custom status literally named like a Jira status (for example *Waiting on Customer*) wins over the keyword code. Other Jira statuses map to Freshworks `2`–`5` by keyword (open/new/to do/backlog → 2; pending/waiting/on hold/blocked → 3; resolved/done/fixed → 4; closed/cancelled/rejected/declined/won't do → 5), else by Jira status category. The preferred Jira status for each code comes first (name matches before keywords), because Freshworks → Jira uses the first matching row; the suggested creation default is the first row with code `2`. Suggested rows carry no direction (both directions).
- **Priorities** use the engine's own name rules (`resolveJiraPriorityToFresh`).

Adding mappings to a rule that already has links changes its mapping signature, so the next sync re-sends the newly mapped fields once — the same as a manual edit.

### 4.3 Duplicate and unsaved changes

**Duplicate** on a rule row opens the wizard on a copy of the rule, titled *Duplicate integration rule*: the same connections, project, issue type, mappings, filters and schedule, named `<name> (copy)`, without an `id` or config slug (slugs are unique) and with `enabled: false`; the copy keeps the source's folder and rule tags ([3.15](#315-folders-and-rule-tags)). Saving creates a new rule and leaves the original unchanged. The template picker is hidden for a copy, and the original's ignored records ([Sync Engine §17](sync-engine.md#17-manual-link-unlink--ignored-records)) are not copied. Enable the copy only after changing what it matches (project, issue type or trigger filters): while it matches the same records, it skips every record the original links and competes with it for new ones ([Project Pitfalls §19](project-pitfalls.md#19-dashboard-frontend)).

Closing the wizard with unsaved changes (a backdrop click, Esc, the X button, **Cancel** or **Open connections**) asks *Discard unsaved changes?* and lists the changed stages; **Keep editing** returns to the form and **Discard changes** closes it. The comparison uses the body the save would send, so edits the save drops anyway (spaces around filter values, empty resolve-field, transition-field and transition-path rows) and values the editor fills in by itself (field-mapping defaults, a select picking the same option again, a status or priority direction left unset, which reads as both directions, the **+ Custom** toggle) do not count. A successful save closes the wizard without asking.

### 4.4 Draft preview, JQL test and warnings

Four read-only aids in the editor; none of them saves, changes the form or blocks **Save**.

- **Preview draft** (footer, next to Save) opens the rule preview dialog, titled *Rule preview: unsaved draft*, for the rule as edited, on one Jira key or Freshworks ticket ID: it posts the body Save would send to `POST /api/integrations/preview-draft` ([API Reference](api-reference.md#post-apiintegrationspreview-draft)). It needs the project key, the issue type and both connections; when one is missing it shows an error and opens Stage 1 without sending anything. A rejected draft (`400` with field details) is reported like a rejected save and opens the stage the details name. For an edited rule the preview sees the rule's own links, so a linked record shows UPDATE; a new rule or a copy sees every existing link as another rule's (SKIP). The dialog opens above the editor; Esc or its close button closes only the dialog.
- **Many records** (a switch at the top of the preview dialog, also for a saved rule's **Preview** button) previews the linked pairs of the rule or the records matching a query, at most 25, 50 (default), 100 or 200, and shows counts, estimated requests, missing mappings, field changes and a row per record, with **Stop**, **Continue** and **Export CSV**. A new rule has no pairs, so it offers only the query ([Sync Engine](sync-engine.md#bulk-preview-many-records)).
- **Check overlaps** (footer) checks one Jira issue or Freshworks ticket against every rule on its site, with the rule as edited in place of the saved one: it sends the body Preview draft would send, with the connection of the record's side, to `POST /api/integrations/routing-check` ([API Reference](api-reference.md#post-apiintegrationsrouting-check)). Each rule shows **Owns the pair**, **Creating**, **Matches**, **Matches, held**, **Excluded after unlink**, **Not checked** or **Does not match** with its checks, and a warning appears when several enabled rules match; it names no winner ([Sync Engine](sync-engine.md#routing-check-one-record-every-rule)).
- **Test JQL** (Stage 3, next to **Jira JQL filter**; disabled without a Jira connection or with an empty filter) sends the filter with the connection, project key and issue type to `POST /api/jira/jql/test` ([API Reference](api-reference.md#post-apijirajqltest)) and shows `N matching issues (approximate)`, up to five sample keys and the JQL sent (`project = "…" AND issuetype = "…" AND (<filter>)`, a trailing `ORDER BY` removed), or the error: Jira's message for invalid JQL, the request's error for anything else (an authentication failure is never shown as invalid JQL). The result is hidden as soon as the filter, the Jira connection, the project or the issue type changes, and when another rule is opened; an older answer arriving after a newer test is dropped.
- **Warnings** (amber list at the top of Stage 2 and of the tables of Stages 4–6) point out what would not work at runtime ([Project Pitfalls §32](project-pitfalls.md#32-rule-editor-warnings-mirror-runtime-rules)). The counter in the footer (`No warnings`, `2 warnings · 1 check not run`) is a button on every stage: it opens a summary of the [checks](#checks-behind-the-warnings) and of all warnings by stage, each with the field, mapping or row it is about and a few words. Choosing one closes the summary, opens its stage and any collapsed section around it, and moves the focus to the row or control, or to the header of the status matrix or the field list when the warning is not about one row. Nothing is loaded, changed or saved on the way, and unsaved values stay; Esc closes only the summary and returns to the counter. The warnings:
  - a field mapping that writes Freshworks → Jira into a Jira cascading select, of which only the parent option is written, or, in a rule without user mappings, into a Jira user picker, which then takes only a value that already is a Jira account id ([Project Pitfalls §9](project-pitfalls.md#9-freshworks--jira-field-values-are-shaped-by-the-jira-field-schema)); fields whose type the editor does not know are not checked;
  - a field the Jira create screen of the issue type requires, without a Jira default, that an issue created from Freshworks would leave empty (map a Freshworks field to it, Freshworks → Jira; its field settings can set a default value on create), including the parent a sub-task issue type requires, which such a create never sends. The create screen is loaded with `GET /api/jira/createmeta` once the Jira connection, project and issue type are known;
  - a Jira → Freshworks field mapping row that is not used because an earlier active row without a condition fills the same Freshworks field, separately on create and on update ([3.4](#34-dynamic-field-mappings-fieldmappings));
  - rows with a condition that can leave the status, priority or assignee / responder unsynced, because no row without a condition writes the field;
  - a required Jira field that only rows with a condition fill, so a create from a ticket that meets none of them fails;
  - a status or priority row that is never used because earlier rows already match it in every direction it syncs (the first matching row wins). Several Jira statuses mapped to one Freshworks status is intended and not reported;
  - for a rule that creates Freshworks tickets and has no field mapping that sets the Freshworks status: no status row marked as the creation default (new tickets then get the status mapped from the issue's Jira status, otherwise one by keyword), or several (only the first is used).
  - for a rule that syncs Freshworks → Jira and has no field mapping that sets the Jira status: the statuses of the Freshworks connection outside `2`–`5` that have no row usable Freshworks → Jira, listed by name and code (for example Freshdesk's built-in `6` Waiting on Customer and `7` Waiting on Third Party). A ticket in such a status leaves the Jira status unchanged. When the rule has Freshworks → Jira rows, every loaded Freshworks status without such a row is listed, `2`–`5` included, because an update no longer falls back to To Do / In Progress / Done; the message then reads "leave the Jira status unchanged when a linked ticket moves into them" and, with 2–5 listed, adds "(a Jira issue created from a ticket in 2–5 still gets To Do, In Progress or Done)". Nothing is listed while the connection's statuses are not loaded.
  - for a rule that has Jira → Freshworks status rows, is not Freshworks → Jira only and has no field mapping that sets the Freshworks status: the Jira statuses of the rule's issue type without a Jira → Freshworks row, listed as leaving the Freshworks status unchanged when a linked issue moves into them. Nothing is listed while the statuses are not loaded.
  - in Stage 2: a labels ⟷ tags filter that is on while the rule has no field mapping between Jira `labels` (or `fields.labels`) and Freshworks `tags` in any direction, so the filter has no effect ([3.13](#313-title-templates-comment-headers-and-labels--tags)).
  - in Stage 6, for a mapping of `group_id`, `department_id`, `company_id`, `product_id`, `status`, `priority`, `source`, `urgency` or `impact`, which hold a number in Freshworks: no option rows (unless the Jira field is a number) or rows without the number; for Jira → Freshworks also a default or fallback value that no row maps and that has no number, that a row for another value takes, or that is stored empty (not for the `_id` fields), and a row without a Freshworks value; for Freshworks → Jira also a row without a Jira value, which clears the Jira field (not reported for the Jira status, which it leaves unchanged). See [Project Pitfalls §32](project-pitfalls.md#32-rule-editor-warnings-mirror-runtime-rules).
  - in Stage 6, a mapping between a Jira date field and a Freshservice date field that holds a time, while the Freshworks connection has no [time zone of dates](#time-zone-of-dates): the day can shift by one.
  - in Stage 6, a mapping whose Freshworks field is a standard name the connection's product lacks (`category`, `sub_category`, `item_category`, `urgency`, `impact`, `workspace_id`, `department_id` or `resolution_notes` on Freshdesk; `company_id` or `product_id` on Freshservice; `custom_fields.<name>` and `cf_` names never count): the provider refuses every create or update that sends it, so a mapping that writes to Freshworks fails the whole write, and one that only reads Freshworks → Jira never gets a value. A mapping that is off on create and update, or against the rule direction, is not reported. On Freshservice, a `workspace_id` mapping that writes on update gets its own warning: the provider refuses an update that changes the workspace, so turn off **Sync on update** for it ([Project Pitfalls §43](project-pitfalls.md#43-an-option-one-freshworks-product-lacks-is-refused-at-the-save-and-in-the-client)). Such a mapping of a numeric-id field (`urgency` on Freshdesk, `product_id` on Freshservice) gets no option-row warning.
  - in Stage 4, a **Fields on resolve / close** row whose field is such a name (for example `resolution_notes` on a Freshdesk rule), for a rule that syncs Jira → Freshworks: the update that resolves or closes the ticket, and later updates of it, are refused. Nothing is shown while the connection's product is unknown.

#### Checks behind the warnings

No warning means something only when the check behind it ran, so the summary lists every check that applies to the rule's direction, mappings and connections, and the footer counts the checks that did not run apart from the warnings:

| Check | Needs |
|---|---|
| Rows and options (unused rows, creation default, option rows, labels ⟷ tags filter) | nothing beyond the form |
| Fields of the Freshworks product (field mappings, fields on resolve / close) | the Freshworks connection |
| Required Jira fields (Freshworks → Jira) | the create screen: Jira connection, project, issue type |
| Jira field types (Freshworks → Jira mappings) | the Jira project details |
| Jira statuses without a row (Jira → Freshworks status rows) | the Jira project details and the issue type |
| Freshworks statuses without a row (Freshworks → Jira) | the Freshworks ticket fields |
| Dates without a time zone (Freshservice connection without one) | the Freshworks ticket fields and the Jira project details |

A check is **waiting** (`Needs a Jira project, …` names what to choose first), **running** (`Checking…`), **passed**, has **warnings**, or is **not checked**: a request failed (a missing permission, a rate limit, a timeout), or the provider returned an empty list, which usually means the account may not read it. A create screen with more fields than Sync Hub reads (20 pages) is *checked in part*: what was found is listed, and the footer says `1 check done in part`. For checks that did not run the summary shows the reason and one **Retry** per failed request. Retry sends only that request (when the Jira project details arrive, the create screen that waited for them is loaded too), for the connection, project, issue type and workspace chosen now, and leaves the form as it is; it sends nothing while the request runs, or before the time a rate limit names. An answer that arrives after one of these was changed is dropped, and a check that is running or not checked lists no warnings from earlier lists. Saving stays available in every state.

### 4.5 Change notes and rule history

Every save that changes a rule records a new version of it on the server: a save in the editor, the enable switch of the rule list (`Enabled` / `Disabled`), an import, a [declarative apply](api-reference.md#post-apiintegrationsapply) (kind Apply), a restore and a deletion. A save that changes nothing records none.

- **Change note** (editor footer, optional, up to 500 characters): sent as `changeNote` next to the rule in `POST /api/integrations` ([API Reference](api-reference.md#post-apiintegrations)) and stored on the version only, never on the rule, so the next save does not repeat it. It is not an unsaved change (closing the editor with only a note typed does not ask), the draft preview never sends it, and it is cleared when the editor opens and after a successful save; a refused save keeps it.
- **History** (rule row, between Edit and Duplicate) lists the versions newest first with their kind, summary, author, time and note; **Show changes** compares a version with the previous one (Field / Before / After, list settings with the number of items added and removed). The author is the session (`session:` and 8 characters of the session's hash, never the cookie), `management-token` for API calls with the bearer token, `insecure-local`, or `system` for versions the server records itself (the baseline recorded at the upgrade to schema v3).
- **Restore** saves an earlier version again as a new version, after a confirmation, with the note typed in the dialog's footer. It restores the mappings, filters and options of that version but keeps the rule's current Jira and Freshworks connections, its config slug, its on/off state and its folder and rule tags (which are not part of a version, [3.15](#315-folders-and-rule-tags)). It writes nothing to Jira or Freshworks and does not undo writes already made there: pairs whose field, status, priority or user mappings differ are sent again when each is next synced, and template or transition changes affect only later writes. The current version, a deletion and a version whose configuration could not be stored have no Restore; the server refuses a version that matches the current configuration or no longer passes validation, and the dialog shows its message. A deleted rule's history is kept but cannot be restored from the dashboard ([Project Pitfalls §19](project-pitfalls.md#19-dashboard-frontend)).
- A sync run records the version it used: the Activity logs show `rule v<N>` next to the run's entries, so a change of behaviour can be matched with the rule's history. Who changed what elsewhere (connections, settings, queue and link actions) is in **Activity logs → Admin changes**.

---

## 5. Example `.env` File

The repository template [`.env.example`](../.env.example) contains:

```env
PORT=3000
HOST=0.0.0.0
DB_PATH=./data/sync.db
LOG_LEVEL=info

# Required: generate a random management secret before starting.
MANAGEMENT_API_TOKEN=
# Optional: queue jobs run at once (1-10, default 3). Lower it for low provider rate-limit plans or small
# containers: the jobs share each site's rate limit, and each attachment transfer can buffer up to 25 MB.
# QUEUE_CONCURRENCY=3

# Optional but recommended: encrypts the stored Jira/Freshworks connection credentials and the alert destinations
# (webhook URLs, API keys, signing secrets).
# Use any long random string, e.g. `openssl rand -base64 48`. Existing credentials are encrypted on the next start.
# With a wrong key the service refuses to start; to change the key, see SETTINGS_ENCRYPTION_KEY_PREVIOUS below.
# If the key is lost: start without it, replace the connections that cannot be read (Connections tab), discard the
# alert destinations (Notifications tab), then start with a new key (docs/configuration.md, "Lost key").
# Keep a backup of the key separately from database backups.
SETTINGS_ENCRYPTION_KEY=
# Key rotation only: put the new key in SETTINGS_ENCRYPTION_KEY and the old one here, then restart. At that start the
# stored credentials are re-encrypted with the new key in one transaction and the log reports
# "Encryption key rotation complete"; remove this variable afterwards (docs/deployment.md, "Rotating the encryption key").
# SETTINGS_ENCRYPTION_KEY_PREVIOUS=
# Development only: requires HOST=127.0.0.1 (never use for shared deployments).
ALLOW_INSECURE_LOCAL=false

# Retention of finished queue jobs and sync logs (invalid/non-positive values use defaults).
# RETENTION_COMPLETED_JOBS_HOURS=24
# RETENTION_FAILED_JOBS_DAYS=30
# RETENTION_LOGS_DAYS=30
# Debug traces (Settings → Debug trace retention overrides these): hours 1-168, failed days 1-30, size cap in MB 100-102400.
# TRACE_RETENTION_HOURS=24
# TRACE_FAILED_RETENTION_DAYS=7
# TRACE_MAX_MB=1024

# Docker Compose only: host interface the container port is published on (default 127.0.0.1).
# Traffic is plain HTTP; use 0.0.0.0 only behind a firewall or a TLS-terminating reverse proxy on another host.
# BIND_ADDRESS=127.0.0.1

# Jira/Freshworks/webhook targets are limited to the vendors' cloud hosts over HTTPS.
# Set to true for Jira Data Center or other self-hosted/internal hosts.
# ALLOW_CUSTOM_PROVIDER_HOSTS=false

# Only when the service is reached through a reverse proxy or tunnel: trust its X-Forwarded-For so
# the failed-login limiter sees real client addresses. Use the proxy's IP/CIDR as seen by the
# service (comma-separated), or true only if the port cannot be reached except through the proxy.
# TRUST_PROXY=
```

To run the application:
1. Copy the example file:
   ```bash
   cp .env.example .env
   ```
2. Set the management token and adjust runtime variables for your host environment.
3. Start the server (`npm run dev` or `npm start`).
4. Access the dashboard at `http://localhost:3000`, enter the management token, and create Jira and Freshworks connections on the **Connections** tab, then configure alert notifications and integration rules (each rule chooses its connections).
