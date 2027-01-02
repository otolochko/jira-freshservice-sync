# Tools & Scripts Reference

This document provides a reference for the command-line scripts, verification suites, container commands, and front-end interface of the **Jira ⟷ Freshworks Sync Hub**.

---

## Table of Contents
- [1. NPM Scripts](#1-npm-scripts)
  - [npm run build](#npm-run-build)
  - [npm start](#npm-start)
  - [npm run dev](#npm-run-dev)
  - [npm run docker:up](#npm-run-dockerup)
  - [npm run docker:up:live](#npm-run-dockeruplive)
  - [npm run lint](#npm-run-lint)
  - [npm test](#npm-test)
  - [npm run test:browser](#npm-run-testbrowser)
  - [npm run test:coverage](#npm-run-testcoverage)
  - [npm run bench](#npm-run-bench)
  - [npm run test:live](#npm-run-testlive)
- [2. Verification Test Suites](#2-verification-test-suites)
  - [externalImportVerification.test.ts](#externalimportverificationtestts)
  - [advancedFeaturesVerification.test.ts](#advancedfeaturesverificationtestts)
  - [resilienceVerification.test.ts](#resilienceverificationtestts)
  - [Running the Verification Suites](#running-the-verification-suites)
- [3. Docker Commands](#3-docker-commands)
  - [Image Build & Standalone Run](#image-build--standalone-run)
  - [Docker Compose Lifecycle](#docker-compose-lifecycle)
  - [Container Shell & Debugging](#container-shell--debugging)
- [4. Dashboard UI Overview](#4-dashboard-ui-overview)
  - [Architecture & Tech Stack](#architecture--tech-stack)
  - [Design System](#design-system-vercel-geist-style-dark--light-themes)
  - [Reading Overview](#reading-overview)
  - [6-stage Integration Configuration Wizard](#6-stage-integration-configuration-wizard)
  - [Operational Views](#operational-views)
- [5. `sync-hub` CLI](#5-sync-hub-cli)

---

## 1. NPM Scripts

The `package.json` scripts automate the build, development, execution, and testing workflows:

```json
{
  "scripts": {
    "build": "npm run build:css && npm run build:web && tsc -p tsconfig.json",
    "build:web": "tsc --noEmit -p src/web/tsconfig.json && node scripts/build-web.mjs",
    "dev:web": "node scripts/build-web.mjs --watch",
    "start": "node dist/server.js",
    "docker:up": "APP_BUILD=$(git describe --tags --always --dirty) docker compose up -d --build",
    "docker:up:live": "APP_BUILD=$(git describe --tags --always --dirty) docker compose -f docker-compose.live-test.yml up -d --build",
    "dev": "tsx watch src/server.ts",
    "lint": "eslint .",
    "test": "npm run build && node --test dist/tests/*.test.js && node --test scripts/*.test.mjs",
    "test:browser": "npm run build && node --test dist/tests/browser/*.test.js",
    "bench": "npm run build && node scripts/bench.mjs",
    "test:live": "npm run build && node scripts/test-live.mjs",
    "test:live:sandbox": "npm run build && node scripts/test-live.mjs --sandbox",
    "build:css": "tailwindcss -c tailwind.config.cjs -i public/tailwind.input.css -o public/tailwind.css --minify",
    "dev:css": "tailwindcss -c tailwind.config.cjs -i public/tailwind.input.css -o public/tailwind.css --watch",
    "test:coverage": "npm run build && node --test --experimental-test-coverage --test-coverage-exclude='dist/tests/**' dist/tests/*.test.js"
  }
}
```

### `npm run build`
- **Command**: `npm run build:css && npm run build:web && tsc -p tsconfig.json`
- **Description**: Builds the dashboard stylesheet and browser code, then invokes the TypeScript compiler using the project's `tsconfig.json`.
- **Details**:
  - `build:css` compiles Tailwind (config: `tailwind.config.cjs`, input: `public/tailwind.input.css`) into the minified `public/tailwind.css` that `public/index.html` loads. The generated file is git-ignored.
  - `build:web` type-checks the browser code in `src/web/` (`src/web/tsconfig.json`) and bundles each entry with esbuild into `public/assets/<name>.js` (see below).
  - Compiles TypeScript files from `src/` into modern ECMAScript modules in `dist/`.
  - Targets `ES2022` with `NodeNext` module resolution and generates source maps (`.js.map`); declaration file emission is disabled (`declaration: false`).
  - Strict type checking (`"strict": true`) ensures type safety across Jira, Freshworks, Fastify, and SQLite boundaries.

### `npm run build:css` / `npm run dev:css`
- **Description**: `build:css` produces `public/tailwind.css` once; `dev:css` rebuilds it on every change to `public/index.html`.
- **Details**: Run `npm run dev:css` alongside `npm run dev` when editing the dashboard UI, otherwise new Tailwind classes will not appear. Tailwind also scans `src/web/**/*.ts`, so class names used in browser code must be complete literals.

### `npm run build:web` / `npm run dev:web`
- **Description**: `build:web` runs `tsc --noEmit -p src/web/tsconfig.json`, then `scripts/build-web.mjs`, which bundles every entry of `src/web` with esbuild into one classic script (IIFE, no minification, no source maps) in `public/assets/`. `dev:web` rebuilds on every change (esbuild does not type-check; run `build:web` or `npm run build` for that).
- **Details**: `src/web` is excluded from `tsconfig.json` and `tsconfig.build.json` (browser code has DOM types and no Node types). `public/assets/` is generated and git- and docker-ignored. The dashboard tests run the shipped files and fail with `run "npm run build:web"` when they are missing or older than the sources.

### `npm start`
- **Command**: `node dist/server.js`
- **Description**: Starts the production Fastify sync server from compiled JavaScript artifacts.
- **Details**:
  - Requires `npm run build` to have been executed beforehand.
  - Automatically loads `.env` settings via `dotenv`.
  - Initialises the SQLite database connection, boots `QueueWorker` and `PollingService`, mounts management API routes, and binds the HTTP server to `HOST` and `PORT`.
  - Uses structured Pino JSON logging for production log management.

### `npm run dev`
- **Command**: `tsx watch src/server.ts`
- **Description**: Starts the local development environment with instant compilation and live hot-reloading.
- **Details**:
  - Utilizes [`tsx`](https://github.com/privatenumber/tsx) (powered by esbuild) to execute TypeScript directly without a manual compilation step.
  - The `watch` flag monitors the filesystem for changes in `src/` and restarts the Fastify server upon file modifications.
  - Formats terminal logs with colored, human-readable output using `pino-pretty`.

### `npm run docker:up`
- **Command**: `APP_BUILD=$(git describe --tags --always --dirty) docker compose up -d --build`
- **Description**: Builds the image from the current checkout and starts it, recording the build (`v2.0.0`, `v2.0.0-14-g4dfea75`, with `-dirty` for uncommitted changes). The dashboard, `GET /api/health/details` and the startup log show it. A plain `docker compose up -d --build` works too, but the version then reads `v2.0.0 (unknown build)`.

### `npm run docker:up:live`
- **Command**: `APP_BUILD=$(git describe --tags --always --dirty) docker compose -f docker-compose.live-test.yml up -d --build`
- **Description**: The same for the live sandbox on `http://127.0.0.1:3001` (see [Live testing](live-testing.md)).

### `npm run lint`
- **Command**: `eslint .`
- **Description**: Runs ESLint (`eslint.config.mjs`) with correctness rules only, no formatting; also run in CI before the tests.

### `npm test`
- **Command**: `npm run build && node --test dist/tests/*.test.js && node --test scripts/*.test.mjs`
- **Description**: Executes the test suite using Node.js's native test runner (`node:test`).
- **Details**:
  - Builds CSS and TypeScript, runs compiled regressions and the three verification suites in `dist/tests/*.test.js`, then the script tests in `scripts/*.test.mjs`: the live-test helpers (including connection selection in `live-connections.test.mjs`) and a run of every benchmark case over 400 links (`bench.test.mjs`).
  - Uses native assertion utilities (`node:assert`) with zero heavy test runner overhead (such as Jest or Mocha).
  - The connection regressions (`connections.test.ts`, shared fixtures in `src/tests/helpers/connections.ts`) and the v1 → v2 schema upgrade cases in `schemaMigration.test.ts` are part of this run; see [Testing](testing.md#regression-suites-srctests).

### `npm run test:browser`
- **Command**: `npm run build && node --test dist/tests/browser/*.test.js`
- **Description**: Runs the dashboard smoke suite (`src/tests/browser/dashboardSmoke.test.ts`) in Google Chrome through `playwright-core`, which downloads no browser: Chrome must be installed (the CI job `browser` uses the runner's). It starts the built server twice over a seeded temporary database, without and with a management token, and covers the parts of the dashboard browser check that need no real Jira or Freshworks ([Testing Playbook](testing-playbook.md#live-and-manual-testing)). `npm test` does not run it. To run it without a build: `node --import tsx --test src/tests/browser/dashboardSmoke.test.ts` (after `npm run build:css` and `npm run build:web`).

### `npm run test:coverage`
- **Command**: `npm run build && node --test --experimental-test-coverage --test-coverage-exclude='dist/tests/**' dist/tests/*.test.js`
- **Description**: Builds CSS and TypeScript, then runs the compiled `dist/tests/*.test.js` suites with Node's built-in test coverage report (excluding test files themselves).

### `npm run bench`
- **Command**: `npm run build && node scripts/bench.mjs`
- **Description**: Measures queue claims, the Inbox, the dashboard, link searches and saves, polling and memory over synthetic databases with 10,000, 100,000 and 1,000,000 links. It contacts no provider and touches no other database. Options (after `--`): `--links 10000,100000`, `--only <case name or regex>`, `--dir <directory>` (default `.artifacts/bench`), `--reuse` (keep the databases of a run of the last 12 hours). Method, data set and results: [Performance](performance.md).

### `npm run test:live`
- **Command**: `npm run build && node scripts/test-live.mjs` (`test:live:sandbox` adds `--sandbox`)
- **Description**: Opt-in end-to-end check against real Jira/Freshworks instances through the running server (see [Live Testing](live-testing.md)).
- **Connections**: The script reads credentials from the `connections` table of the selected database. It uses the oldest Jira and the oldest Freshworks connection unless you pick one by id or name with `--jira-connection` / `--fresh-connection` or `LIVE_JIRA_CONNECTION` / `LIVE_FRESH_CONNECTION`; the connection names are printed (never secrets). They must be the connections of the selected integration, otherwise the run stops before creating anything. It fails with a clear message when no connection of a type exists.

---

## 2. Verification Test Suites

The codebase contains node:test suites under `src/tests/` (run by `npm test`) that validate complex configuration migrations, image transformation pipelines, trigger filters, and database persistence.

### `externalImportVerification.test.ts`
- **Path**: `src/tests/externalImportVerification.test.ts`
- **Purpose**: Validates the migration engine's ability to ingest, parse, and normalize integration definitions exported from external synchronization engines.
- **Coverage**:
  1. **Rules Metadata**: Validates extraction of multiple sync rules (Incidents, Service Requests), Jira project keys (`DEMO`), Jira issue types (`[System] Incident`), Freshworks ticket types, and bidirectional synchronization directions.
  2. **Status Transition Matrix**: Confirms mapping of multiple Jira statuses to Freshworks numerical status codes (`Open` ➔ `2`, `Resolved` ➔ `4`, `Pending Third-Party` ➔ `6`) and verifies the `isCreationDefault` flag for ticket provisioning.
  3. **Priority Matrix**: Verifies bidirectional translation of priority levels (Jira `Low`, `Medium`, `High`, `Highest` ⟷ Freshworks `1`, `2`, `3`, `4`).
  4. **User & Assignee Mapping**: Validates Atlassian Account ID to Freshworks User ID mappings alongside fallback user assignments.
  5. **Dynamic Field & Value Mappings**: Asserts field-to-field mapping rules (e.g. Category `customfield_10191` ⟷ `category`, Support Group `customfield_10180` ⟷ `group_id`), directionality (`FRESH_TO_JIRA`), lifecycle flags (`syncOnCreate`, `syncOnUpdate`), and categorical value transformation tables.

---

### `advancedFeaturesVerification.test.ts`
- **Path**: `src/tests/advancedFeaturesVerification.test.ts`
- **Purpose**: Comprehensive test suite covering inline image transformations, Atlassian Document Format (ADF) parsing, trigger filters, and SQLite schema round-trip storage.
- **Coverage**:
  1. **InlineImageService & ADF Helpers**:
     - **Pairing Comments**: Validates generation and regex detection of machine-readable pairing tokens (`[###jira-sync-hub:...]` and backward-compatible legacy pairing tokens).
     - **Inline Image Processing**: Extracts Freshworks inline attachment URLs (`<img src="...">`), downloads binary payloads, uploads them to Jira attachments via the Jira client, and replaces inline tags with `[Image: filename]` HTML placeholders and derives plain-text comment bodies from that HTML.
     - **ADF Rendering**: Validates translation of Atlassian Document Format `mediaSingle` and `media` nodes into HTML (`<em>[Image: label]</em>` text placeholder, no `<img>`) and plain text (`[Image: label]`).
  2. **Trigger Filter Conditions**:
     - Tests rule qualification criteria on Jira issues (e.g., label array matching `freshservice-integration`).
     - Tests Freshworks ticket qualification with status mapping cross-referencing (e.g., status code `6` matching `Pending Third-Party`) and custom field values (e.g., vendor matching).
     - Validates evaluation operators: `CONTAINS`, `EQUALS`, `NOT_EQUALS`, and `STARTS_WITH`. The newer operators (`NOT_CONTAINS`, `IN`, `IS_EMPTY`, `IS_NOT_EMPTY`) and `ALL`/`ANY` groups are covered by `src/tests/triggerFilterGroups.test.ts`; the wizard's inline filter editor by `src/tests/dashboardTriggerFilters.test.ts`.
  3. **External Config Trigger Filter Parsing**:
     - Tests extraction of external `itemsFilters` into typed `jiraFilters` and `freshFilters` rule definitions.
  4. **Database Round-Trip Persistence**:
     - Persists an integration rule containing complex JSON `trigger_filters` and `pairing_comment_enabled` flags into an SQLite database (`:memory:` and disk) and validates exact object deserialization.

---

### `resilienceVerification.test.ts`
- **Path**: `src/tests/resilienceVerification.test.ts`
- **Purpose**: Verifies retry/error classification, rate-limit cooldowns, HTML error extraction, and Jira edit-screen metadata filtering.

### Running the Verification Suites

All three verification suites run as part of `npm test`. To run one on its own, use `npx tsx --test`, or `node --test` on the compiled file after `npm run build`:

```bash
# Run external integration parser verification
npx tsx --test src/tests/externalImportVerification.test.ts

# Run advanced features, ADF, and trigger filter verification
npx tsx --test src/tests/advancedFeaturesVerification.test.ts

# Run retry/error classification and Jira editmeta verification
npx tsx --test src/tests/resilienceVerification.test.ts

# After a build, e.g.:
node --test dist/tests/resilienceVerification.test.js
```

A successful run reports every test as passing (`# fail 0`) in the node:test summary.

---

## 3. Docker Commands

### Image Build & Standalone Run

```bash
# Build the production Docker image with tag
docker build -t jira-freshservice-sync:latest .

# Set both tokens in .env and prepare ./data ownership for UID 1000 first.
# Keep DB_PATH=/app/data/sync.db inside the container.
# Run container with persistent SQLite volume and environment file
docker run -d \
  --name jira-sync \
  -p 3000:3000 \
  -v $(pwd)/data:/app/data \
  --env-file .env \
  -e DB_PATH=/app/data/sync.db \
  --stop-timeout 300 \
  --restart unless-stopped \
  jira-freshservice-sync:latest
```

---

### Docker Compose Lifecycle

The recommended deployment method uses Docker Compose:

```bash
# Build and launch service in background
docker compose up -d --build

# Check status of running container
docker compose ps

# Stream logs in real time
docker compose logs -f jira-freshservice-sync

# Recreate the service after editing .env
docker compose up -d --force-recreate jira-freshservice-sync

# Shut down service (preserves SQLite data in ./data)
docker compose down
```

---

### Container Shell & Debugging

```bash
# Open an interactive shell inside the runner container
docker compose exec jira-freshservice-sync sh

# Inspect database file inside container
docker compose exec jira-freshservice-sync ls -lh /app/data

# Verify Fastify health check / port availability from within container
docker compose exec jira-freshservice-sync wget -qO- http://127.0.0.1:3000/api/health
```

---

## 4. Dashboard UI Overview

The web dashboard is an integrated Single Page Application (SPA): the Alpine.js markup is `public/index.html`, the code is in `src/web/` (bundled by `npm run build:web` into `public/assets/dashboard.js`, served only with a session). It provides enterprise administration, real-time sync metrics, rule configuration, and log auditing.

| Navigation | Pages | Use it to |
| --- | --- | --- |
| Start | Overview, Inbox | Check system activity and resolve blocked work |
| Synchronization | Sync rules, Synced issues, Queue, Bulk migration | Configure rules, inspect pairs and jobs, and run a backfill |
| Monitoring | Activity logs, Notifications | Trace a sync and configure failure notifications |
| Configuration | Connections, Settings | Manage provider accounts, maintenance, retention and backups |

From 768 px, collapse the left sidebar with the button by the brand. The icon rail keeps the same order and the browser remembers the choice in `syncHub.sidebarCollapsed`. On narrower screens use the bottom bar for Overview, Inbox, Rules and Issues. **More** opens the remaining pages. Search is available in both layouts.

Start on **Overview** to check linked pairs, enabled rules, queue depth and success rate. **Needs attention** summarizes the Inbox when there is work to review. Open **Inbox** to act on those items or **Queue** to inspect individual jobs. The rule summary shows recent polling status. Use the activity charts for trends and **Activity logs** for a full history.

### Architecture & Tech Stack

| Technology | Purpose | Implementation |
| :--- | :--- | :--- |
| **Alpine.js 3.x (CSP build)** | Reactive State Management | Declarative reactivity (`x-data`, `x-model`, `x-show`, `x-transition`); the CSP build parses each markup expression without `eval`, so logic lives in typed methods of `src/web/parts` |
| **Tailwind CSS** | Styling & Design System | Utility-first styling compiled at build time (Tailwind v3 CLI) with dark mode and custom color tokens |
| **Lucide** | Iconography | Outline icon font (`icon-*` classes) for action controls, statuses, and navigation; Font Awesome Brands only for the Jira, Slack, Teams and Discord marks |
| **Geist / Geist Mono** | Typography | Interface and monospace typefaces (`font-sans`, `font-mono`) |
| **Fastify Static** | Asset Delivery | Served directly by Fastify (`@fastify/static`) with SPA client-side fallback |

---

### Design System (Vercel Geist style, dark & light themes)

The dashboard follows the style of Vercel's Geist design system (see [Dashboard design](ui-design.md)) and ships two themes:
- **Theme switch**: the sun/moon button in the sidebar (or the top header on small screens) toggles dark and light. The choice is stored in `localStorage` (`theme`); on first visit the OS `prefers-color-scheme` is used. A small blocking script in `<head>` (`src/web/theme.ts`, served as `/assets/theme.js`) applies the theme before first paint.
- **Local/UTC dates**: the Local/UTC switch (sidebar, rail or top header) sets how timestamps are shown: in the browser's time zone (default; the tooltip names it) or in UTC with a `UTC` suffix. The choice is stored in `localStorage` (`syncHub.timeZone`, only `utc` selects UTC). It covers every timestamp the dashboard formats (queue jobs, failed jobs, links, Inbox, audit logs, Bulk migration tasks and diagnostics, backups, the hourly Throughput chart and the next window of a Poll now refused outside the operating hours). The Activity logs From/To days, the daily Activity charts, rule schedules and CSV/JSON exports stay UTC; relative times (`5m ago`) do not change, and neither does a time inside a message written by the server (the stale-polling problem of the health popover, ISO UTC).
- **Command palette**: `Ctrl+K` or `⌘K` (or the Search button of the sidebar, rail or top header) opens a search over the tabs, the rules (a rule whose configuration cannot be read opens the Sync rules tab), the connections and, after a 300 ms pause and from two characters, the synced pairs (`GET /api/links?q=&limit=8`, the same Jira key substring or Freshworks ID prefix search as the Synced issues page). Arrow keys (wrapping), Home and End move the highlight, Enter or a click runs it, Esc, the backdrop or the shortcut again close it. Every entry only navigates through the existing paths: a tab, the rule editor, the connection dialog, or the Synced issues tab narrowed to the pair's rule and searching its Jira key, with its row expanded and its details loaded once the first page lists it. Search for **Manual sync** to open an empty dialog. A query that is a Jira key (`SD-101`) or a Freshworks ID (`42` or `#42`) also offers **Manual sync**, which opens the prefilled dialog (`#42` becomes `42`, a key is put in capitals; the rule is chosen only when one rule is eligible, otherwise the selected eligible rule is kept or Auto lets the server match it) and focuses **Run sync**: the operator sends it. The shortcut does nothing (and keeps the browser's own) while another dialog is open, including a confirmation, and never with Shift or Alt (`Ctrl+Shift+K` stays Firefox's Web Console) ([Project Pitfalls](project-pitfalls.md) section 19).
- **Tokens**: theme color variables (RGB channels) are declared in `tailwind.config.cjs` and swapped by the `dark` / `light` class on `<html>`; chart CSS variables (`--viz-*`) are declared in `public/tailwind.input.css`. Existing Tailwind utilities (`slate-*`, `blue-*`, `emerald-*`, …) therefore adapt automatically; `canvas`, `card`, `fg` and `scrim` are semantic tokens.
- **Dark**: canvas `#000000`, cards `#0A0A0A`, borders white at 13%, text `#EDEDED`, secondary text `#A1A1A1`, links `#52A8FF`.
- **Light**: canvas `#FAFAFA`, cards `#FFFFFF`, borders black at 9%, text `#171717`, secondary text `#666666`, links `#0068D6`.
- **Primary buttons**: monochrome (`bg-fg text-canvas`); blue is used for links and focus only.
- **Confirmations**: deleting a rule, connection, notification, migration task or failed jobs, clearing migration history or field mappings, applying a template over edits, restoring a rule revision, a push, unlink, retire pair and a connection site change all ask in one dashboard dialog that lists the impact (what is deleted or dropped, what stays, counts); Esc, the backdrop and Cancel send nothing.
- **Status colors**: green `#45A557`, red `#E5484D`, amber `#FFB224`, with darker text shades in the light theme to keep contrast; run/log statuses are a coloured dot with a sentence-case label.
- **Typography and icons**: Geist for UI text, Geist Mono for ticket keys, timestamps and JSON payloads; Lucide outline icons, Font Awesome Brands only for brand marks.
- **Accessibility**: visible focus ring (`--focus` token), keyboard navigation, `prefers-reduced-motion` respected.
- **Adding a color**: edit the palettes in `tailwind.config.cjs`, then run `npm run build:css`.

---

### Reading Overview

| Card | What it counts | Where it leads |
| --- | --- | --- |
| Synced issues | Linked Jira issues and Freshworks tickets | Synced issues |
| Active rules | Enabled rules among readable rules, including those outside their operating hours | Sync rules |
| Queue | Pending and running jobs | Queue |
| Run success | Percentage of runs in the selected UTC period whose latest attempt has no failed step | Activity logs for the same UTC dates, filtered to failures if any occurred |

If there are no rules, **Set up synchronization** guides you through adding both connections, creating a rule, previewing a record and enabling the rule.

**Needs attention** uses the Inbox counts from `GET /api/health/details`. Open Inbox to see affected records and recovery actions. A job already grouped under a pair or uncertain creation contributes to that group, so the total can differ from the failed job count.

For bulk recovery, open **Queue → Failed**. **Retry all failed** and **Dismiss all failed** apply to every failed job across all pages and rules, so they are hidden while a Rule or Priority filter is set. Dismissal requires confirmation. Use the row actions for one job.

The rule summary shows up to six rules. Configuration and polling problems come first. Maintenance, schedule windows and rate limits can explain a pause in polling. A healthy poll confirms discovery ran successfully. Check the queue and logs to verify delivery of a particular ticket.

---

### 6-stage Integration Configuration Wizard

The modal wizard (`openWizardNew()`) allows administrators to create and fine-tune synchronization rules through six sequential stages:

```
[ 1. General & Direction ] ──> [ 2. Features & Subtasks ] ──> [ 3. Trigger Filters ] ──> [ 4. Status Matrix ] ──> [ 5. Priority Matrix ] ──> [ 6. Field Mappings ]
```

1. **Stage 1: General & Direction**:
   - The **Jira connection** and **Freshworks connection** the rule syncs with (both required for an enabled rule; created on the Connections tab). Project, issue type, status, priority, user and field pickers load from the selected connections and reload when they change.
   - Rule name, Jira project key, Jira issue type, and Freshworks ticket type / department / group, and on Freshdesk company / product instead of the department. On a Freshservice connection a **Freshservice Workspace** select follows the connection pickers: its empty option reads `Primary workspace (<name>)`; choosing a workspace clears the group and reloads the fields, groups and statuses of that workspace, and switching the connection clears it. It is not sent for a Freshdesk connection.
   - Sync direction: Bidirectional (`↔`), Jira ➔ Freshworks (`→`), or Freshworks ➔ Jira (`←`).
   - Conflict resolution strategy: *Last Modified Wins*, *Jira Master*, or *Freshworks Master*.
   - Polling interval (default 120 seconds), operating schedule (a searchable IANA time zone field, empty for UTC; working hours in that zone, with a line under them giving the window in the browser's time zone with today's offset when it differs, or `No hour restriction` for equal times; Monday–Sunday working-day toggles, at least one on; holiday dates added from a date input as removable chips; a live preview of the current time in the rule's zone and **Active** or **Paused until …** from the server's `isWithinSchedule`), and linked-record sweep frequency.
2. **Stage 2: Features, Subtasks & Linking**:
   - Toggles for comment synchronization, internal note privacy, and attachment mirroring.
   - Jira Remote Web Link generation leading to the Freshworks ticket.
   - Subtask ⟷ Child Task synchronization with customizable Jira subtask issue type name and direction.
   - **User mappings** (collapsed): Jira user ⟷ Freshworks agent pairs and fallback assignees, suggested from the project's assignable users and the connection's agents.
   - **Advanced** (collapsed): internal comments and private notes, inline images, public attachments only, pairing comment, and the cross-reference custom fields ([Configuration §4](configuration.md#4-setup-wizard-dashboard-ui)).
3. **Stage 3: Trigger Filters**:
   - Optional Jira JQL filter with **Test JQL**, combined with the Jira trigger filters by AND.
   - Separate Jira/Freshworks conditions scoped to all, new, and already-linked records, edited inline, with "+ group" for AND/OR groups ("all of" / "any of", one subgroup level).
4. **Stage 4: Status Mapping Matrix**:
   - N-to-1 status mapping table between Jira workflow steps and Freshworks status codes (the connection's statuses, custom ones included, or a typed code), with a direction per row.
   - **Initial Creation Default**: Flag that designates the default status assigned when a ticket is created (not on a Freshworks ⟶ Jira only row).
   - **Fields on resolve / close**, **Custom statuses counted as closed (linked sweep)**, **Jira transition fields** and **Jira transition paths** ([Configuration §3.5](configuration.md#35-status-mappings-statusmappings)).
5. **Stage 5: Priority Mapping Matrix**:
   - Urgency alignment (e.g., Jira `Highest` ⟷ Freshworks `4 - Urgent`), with a direction per row.
6. **Stage 6: Field Mappings**:
   - Dynamic field mapping rows for core and custom fields (`customfield_xxxxx` ⟷ `cf_xxxxx`).
   - Directionality toggle per individual field.
   - Lifecycle flags, fallback values, and value mappings per field; option values are suggested from the Jira field's allowed values and the Freshworks field's choices, with the options no row maps listed. Feature toggles, including inline images, are configured in Stage 2.

Closing the wizard with unsaved changes (backdrop, Esc, X, Cancel, Open connections) asks *Discard unsaved changes?* with the changed stages; a successful save closes it directly. The footer's optional **Change note** (up to 500 characters) is sent as `changeNote` with the save and stored on the rule's new version only, never on the rule; it is not an unsaved change, and it is cleared when the editor opens and after a save.

---

### Operational Views

The dashboard remembers the last selected main tab in browser `localStorage` (`syncHub.activeTab`) and restores it on reload. Missing or unknown saved values open Overview; unavailable browser storage does not block navigation. The Sync rules page keeps its List / Map choice in `syncHub.rulesView` (only `map` selects the map).

- **Auto-refresh** is shared across pages and saved in `syncHub.autoRefresh` (on by default). Page data refreshes on entry and after user actions. When enabled, the active page also refreshes in the background. Overview activity and Activity logs refresh every 4 seconds, Inbox every 16 seconds and Queue every 10 seconds. Bulk migration refreshes every 4 seconds while a task is queued, running, pausing or cancelling. Engine stats and health continue to refresh with the switch off; the Settings polling card (the `polling` rows of the health report) rides that health refresh every 16 seconds whatever the switch says, and also loads on entering the tab, on Refresh and when the browser tab is shown again. The refresh timers skip hidden browser tabs.
- **Activity charts**: switch between Synced items and Runs alongside Direction on Overview. The charts are fed by `GET /api/stats/daily`, with one 7/14/30/90-day range control (`localStorage` `syncHub.chartRange`, default 14, UTC days). On a large installation they and **Run success** can be up to a minute behind, also after Refresh ([why](api-reference.md#get-apistatsdaily)). Hover or arrow keys show a crosshair tooltip; each chart has a "Show data" table. Series colors are the `--viz-*` tokens (validated per theme); failed series always use the critical red.
- **Integration rules list**: one compact full-width row per rule, laid out like the Connections view: name, Jira project key and direction; the Jira and Freshworks connections (or a "No connection" warning); issue type, conflict policy, status/priority/field mapping counts and the operating schedule (`09:00-18:00 Europe/Kyiv · Mon–Fri · +2 holidays`: the hours in the rule's zone when both the start and the end are set, the working days unless all seven, the holiday count, and the zone also when only days or holidays restrict a rule whose zone is not UTC; in Local mode the hours are followed by the same window in the browser's time zone with today's offset when it differs, e.g. `(08:00–17:00 local time today (UTC+01:00))`); a telemetry line: the linked pair count ("N linked", from the `summary` of `GET /api/integrations`; it opens the Synced issues tab filtered to the rule), **Last poll** and **Next poll** of the directions the rule polls (from the health report: "never", "5m ago", "due", "in 2m", "paused" under maintenance, "—" for a disabled or unconnected rule) and an amber "last poll failed" marker whose tooltip holds the error; the synced features (comments, attachments, subtasks, web links, resync checks) and the short ID. The enable switch and the actions sit on the right: Resync, Poll now, Preview, Export, Edit, History, Duplicate and Delete. **History** opens a dialog with the rule's saved versions, newest first (`GET /api/integrations/:id/revisions`, 20 per page with **Load older**): the version, its kind (Baseline, Create, Update, Import, Apply, Restore, Delete), the summary (`Changed: Field mappings, Status mappings`), who made it (`session:<8 hex>`, `management-token`, `insecure-local` or `system`), when, its change note and, behind **Show changes**, a Field / Before / After table against the previous version. **Restore** on an earlier version asks for confirmation (*Restore revision*: it restores the mappings, filters and options of that version, keeps the current connections, config slug, folder and tags, and on/off state, writes nothing to Jira or Freshworks and does not undo changes already made there, re-sends pairs whose mappings differ only when each is next synced, and is saved as a new version), then sends `POST /api/integrations/:id/revisions/:version/rollback` with the optional change note typed in the dialog's footer; the rules and the history reload afterwards. The current version, a deletion and a version without a stored configuration have no Restore. **Duplicate** opens the wizard on a copy of the rule (`<name> (copy)`, no id, no config slug, disabled; ignored records are not copied) that is saved as a new rule ([Configuration §4.3](configuration.md#43-duplicate-and-unsaved-changes)). **Poll now** (`POST /api/integrations/:id/poll`) polls the rule on the scheduler's next look instead of waiting for its interval; it is disabled, with the reason as its tooltip, while sync is paused for maintenance or a maintenance window holds the rule, for a disabled rule and without both connections, and the server's refusal (outside the operating hours, rate limited) is shown as a toast; outside the operating hours it adds the start of the next window (`nextAvailable`) in the chosen Local/UTC format. A request during a running cycle says that one more cycle follows it ([Scheduled Synchronization](polling.md#poll-now)). Resync and Poll now ask for confirmation first, so a misclick queues nothing; the Resync confirmation counts the synced pairs it queues a job for (the rule list is reloaded first). The delete confirmation counts the rule's synced pairs and its pending and failed queue jobs and says that the rule's change history is kept. Preview opens a modal that runs the rule's dry-run (`POST /api/integrations/:id/preview`) on one Jira key or Freshworks ticket ID (the source is fixed for one-way rules) and shows the action (CREATE / UPDATE / SKIP), reasons, errors and a current-versus-proposed field table. The rule editor's **Preview draft** opens the same modal, titled *Rule preview: unsaved draft*, for the rule as edited and not saved (`POST /api/integrations/preview-draft`); the editor also offers **Test JQL** for the Jira JQL filter and shows non-blocking warnings ([Configuration §4.4](configuration.md#44-draft-preview-jql-test-and-warnings)). Nothing is written. **Check a record** in the page header opens the routing check, which shows for one Jira key or Freshworks ticket ID how every rule on that site treats it (`POST /api/integrations/routing-check`), and the rule editor's **Check overlaps** does the same with the unsaved rule. It writes nothing either. Rule rows whose stored configuration cannot be read (`invalid` of `GET /api/integrations`) are listed above the rules with their name, ID, a "Configuration cannot be read" label and **Delete** only: polling and sync skip them, and the row says to restore the database from a backup to keep their synced pairs, or to delete the rule. Their delete confirmation names the rule as `(configuration cannot be read)` and counts its pairs and jobs like any other.
- **Inbox** (the **Inbox** tab, right after Overview): everything failing or blocked across all integrations from `GET /api/inbox`, in seven groups: Service (missing `SETTINGS_ENCRYPTION_KEY`, saved alert destinations that cannot be read, failed or overdue backups, a stalled queue), Rules that cannot sync (no connection, enabled or with queued jobs waiting for one, or a rule row whose configuration cannot be read), Settings to review (an enabled rule whose settings check found something Jira or Freshworks no longer has; [Configuration §3.12](configuration.md#312-operating-schedule--reconciliation)), Polling (a failed or stale direction that should be running), Uncertain creations (unresolved for 15 minutes, or with a failed job), Synced pairs (in review, with a missing record, or with a delivery reserved for more than 15 minutes) and Failed jobs (those that belong to none of these). A pair's or creation's failed jobs are shown under it (the newest three) and counted once. The Failed jobs card has a **List / By cause** switch (kept in `syncHub.inboxJobsView`, default List): **By cause** (`GET /api/inbox?view=groups`) lists the standalone failed jobs as groups of one rule, direction, category and cause, with filters by rule, direction and category, the job and record counts, the first and last failure, the error hint or Edit rule, and **Show jobs**, which opens the group (`GET /api/inbox/job-groups/:groupId`) with paging and a search by Jira key or Freshworks ticket id. Job rows link the record and have a **Log** button that opens Activity logs for it. The sidebar item (and the mobile tab) shows the item count as a badge, hidden at 0; it comes with the health report, and the page itself loads only while it is shown (on entering it, every 16 s with the health check while Auto-refresh is on, on its Refresh button and after its own actions). Actions reuse the existing paths: Back up now and Backup settings; Open queue; Open notifications; Edit rule (the wizard; Open sync rules for a rule whose configuration cannot be read) and Edit connection (the connection dialog; the replacement dialog for a connection whose configuration cannot be read); for an uncertain creation, Copy marker, Resolve with the record that contains the marker (checked by `POST /api/integrations/:id/creation-intents/resolve`) and **Reject and allow retry** when no record contains it (`POST /api/integrations/:id/creation-intents/reject`, after a confirmation: the server first searches the target provider for the marker and refuses when a record has it, naming that record and prefilling it as the resolve target; a Freshservice search without a match returns `searchIncomplete: true` because the listing covers only the primary workspace. When the search is incomplete, check the target provider yourself, then choose **I searched; reject anyway** in the second confirmation only if no record contains the marker. A successful rejection queues a retry when the rule is enabled and permits the direction. For a disabled rule or a direction it does not support, the server returns `queued: false`); for a pair, the same push buttons, **Resync this pair**, Unlink (with "Prevent automatic re-creation", on by default) and confirmations as the Synced issues page, plus **Retire pair** for a pair with a missing record (`DELETE /api/integrations/:id/links/:linkId`, refused while either record exists); for a job, Retry (only a scheduled sync job of an existing rule whose pair is not in review or missing; otherwise a note says why) and Dismiss. In the List view, lists stop at 100 with "Showing the first 100 of N"; the By cause view pages through all groups and jobs. The Synced issues "Needs attention" filter is a different list: it also shows pairs with unfinished work recorded only in the link metadata, which the Inbox leaves out.
- **Sync rules folders and tags** (JFSHD-179): a folder bar above the rules (All rules, No folder and each folder, with its rule count over all rules, and **New folder**; a selected folder can be renamed or deleted, and the delete confirmation says how many rules move to No folder), a **Rule tag** filter beside the search, a tag chip on each rule that filters by it, and a **Folder and tags** action on each rule that opens a dialog with a folder select and a tag editor. The rule editor's General stage has **Folder** and **Rule tags** fields; a new rule starts in the selected folder and Duplicate keeps the source's. They are organization only ([Configuration §3.15](configuration.md#315-folders-and-rule-tags)), not rule settings, and the filters are not access control.
- **Sync rules search, filters and views**: above the rules, a **Search** box (name, config slug, Jira project key, connection names and the Freshworks workspace, group, department, company or product id), a **State** filter (All states, Enabled, Disabled, Needs attention: the enabled rules whose state is *Check connections*, *Failed jobs*, *Poll failed*, *Poll overdue* or *Rate limited*; *Catching up*, a waiting state after a partial Freshworks scan, is not in it), a **Direction** filter and a **Connection** filter (a rule that uses the connection on either side; a filter on a connection that is deleted meanwhile is cleared when the connection list is next loaded), **Clear filters** (which also resets the folder and the rule tag) and a "Showing N of M rules" line. The filters apply to both views, are kept when the view is switched and are not saved: a reload clears them. Each row and each map chip shows the rule's state in words (`Poll failed`, `Poll overdue`, `Awaiting poll`, and the other labels of the Overview table; one source, `ruleStateOf`) with a coloured dot. A **List / Map** switch (a radio group) chooses the view. The choice is saved in `localStorage` (`syncHub.rulesView`; only `map` is stored as the map, any other value opens the list). Rule rows whose configuration cannot be read are listed above the rules in both views, always, so a page never shows nothing for a rule that exists.
- **Sync rules map**: three columns drawn from the rules, the connections and the health report already loaded (the map is drawn once the connection list has been loaded at least once, and a failed later refresh keeps it on the list it holds; when no list could be loaded at all, the tab shows an alert, *The connection list could not be loaded, so the map cannot be drawn. Reload the page to try again.*, with **Show the list**, which switches to the list and moves the focus to the List radio; while the first load is in flight nothing is drawn): the Jira projects on the left, one chip per rule in the middle, the Freshworks targets on the right (`Workspace 3 · Group 12 · Department 5`, on Freshdesk also `Company 8 · Product 3`, ids only: names would need a provider call and the map makes none). Each project and target sits in a box of its connection, and the connection boxes sit in a frame per site; connections to the same site (same Jira base URL, or Freshworks domain and platform) share a frame, a connection that cannot be read or that no longer exists is outlined dashed with *Cannot be read* or *Not found*, and a rule side with no connection goes to a *Not assigned* frame. Each of the three gives an enabled rule the state *Check connections*, in the map, the list and the Overview table. A chip shows the rule name, the direction icon, the linked pair count and the state; a disabled rule has a dashed chip and line. The lines are neutral grey (dashed for a disabled rule, in the critical colour for a failing rule: *Check connections*, *Failed jobs* or *Poll failed*); each has a short horizontal stub at its chip end, and the arrowheads sit on the stub, only at the chip, and show the direction (`→ chip →`, `← chip ←`, `← chip →`). Selecting a chip, a node or a line (click, or Enter on the focused element) lights that rule or node with what it connects and mutes the rest. The details panel below the map lists a rule's two sides (site, connection, project or target), its connection problems and two buttons: **Show synced pairs** (opens Synced issues for the rule) and **Edit rule** (opens the rule editor); for a node it lists the rules that use it. **Close** or Escape clears the selection. The zoom buttons step 25% between 50% and 150% (**Reset** returns to 100%). The map is one tab stop: the arrow keys move along a column, and between a chip and its two endpoints (Left and Right); a key with Alt, Ctrl, Meta or Shift is left to the browser. **Show as table** opens a plain table of the filtered rules (Rule, Direction, Jira, Freshworks, Pairs, State) for readers who need text. On a narrow screen the map scrolls sideways. Opening or using the map sends no request and starts no timer; only **Show synced pairs** and **Edit rule** load what the page or the editor they open needs.
- **Synced issues page** (the **Synced issues** tab, also opened by the "Synced issues" card): the pairs with search, paging, a State column (`NEEDS_REVIEW`, `MISSING_REMOTE`, `RECOVERY_PENDING`, `CLOSED`, `ACTIVE` from `GET /api/links`, shown as "Needs review", "Record missing", "Recovery pending", "Closed", "Active"), a "Last synced" time and an All / "Needs attention" filter (`attention=1`). Opened from a rule's linked count, the list is narrowed to that rule (`integrationId`), shown as a removable "Rule: <name>" chip that search and the attention filter combine with; the sidebar and the dashboard card open it unfiltered, and leaving the page drops the rule filter. Entering the page also reloads the integration rules, which decide the push buttons. A row expands to show the pending items, the missing-record note, notes on why a push is not offered, the push buttons and the outcome of the last push of that pair; a status line above the table repeats the last outcome as "KEY / #id: outcome". Expanding a row also loads the pair's details (`GET /api/links/:id/details`, again when a push, link or refused unlink of that pair ends, while a successful unlink or retire collapses the row; collapsing the row or leaving the page drops a late answer, and a pair deleted meanwhile reads "This pair no longer exists"): two cards side by side (stacked on small screens), **Last synced state in Jira** and **Last synced state in Freshworks**, with Status (Jira with its status category; Freshworks 2-5 as Open, Pending, Resolved, Closed, other codes, custom statuses included, as `Status N`), Priority (Freshworks 1-4 as Low to Urgent), Assignee (the name from the rule's user mappings, else the raw ID; "Unassigned") and Updated, as the hub recorded them at the last sync, not read live; **Recent syncs**, the five newest runs of the pair's ticket under its rule (status, time, action, trigger, direction, message and error, never payloads; "Older syncs are in the Activity logs" when there are more); **Open in Activity logs** (filtered to `#<ticket>` and the rule) and **Preview** (the rule's read-only dry run on the Jira key, or on the ticket when the issue moved out of the rule's project; hidden while the rule is not loaded, and for a moved issue under a rule that syncs only from Jira). A push asks for confirmation and queues the existing manual sync (`POST /api/sync/manual`); the page then checks the queue job every 2 seconds, up to 30 times, until the user leaves it. The job decides the outcome ("Failed: ...", "Still retrying: ...", "Still queued: check the queue"); for a completed job the log run `GET /api/logs/runs?runId=<jobId>` supplies the message. A completed job without a log run shows "Completed: no changes were logged", or "Completed: no changes were logged; a record is still missing" when the pair is still marked as missing (the reloaded row, or a read of that pair alone when the reloaded page does not hold it) (a log run is not written for every path that checked or wrote something; see [Project Pitfalls](project-pitfalls.md) section 13). A resume is reported as done only when the reloaded pair is no longer in review ("Resume not completed, the pair still needs review: ..."). Buttons are offered only when the rule is enabled with both connections and its direction allows the side: "Push Jira to Freshworks" and "Push Freshworks to Jira"; on a bidirectional rule `JIRA_WINS` hides the push from Freshworks and `FRESH_WINS` hides the push from Jira; a moved issue outside the rule's project offers no push from Jira; a pair with a pending creation recovery offers none; a pending Jira description, post-create step or unfinished Jira transition path hides the push from Jira and labels the other "Retry from Freshworks"; a pair in `NEEDS_REVIEW` offers only "Resume from Freshworks" (resuming from Jira is API only). See [Project Pitfalls](project-pitfalls.md) section 13. **Resync this pair** queues a forced resync of the pair ([`POST /api/integrations/:id/links/:linkId/resync`](api-reference.md#post-apiintegrationsidlinkslinkidresync), without a direction, so the rule decides the side and every mapped field is written again) after a confirmation that names the side, and is tracked and reported like a push; it is hidden in the states the route refuses: a rule that is missing, disabled or without both connections, a pair in review, with a missing record, a pending creation recovery or Jira description image repair, and a pending Jira status on a rule that syncs only from Jira. **Link existing pair** in the page header opens a form (rule with both connections, Jira key, Freshworks ID, initial sync, pairing artifacts) for `POST /api/integrations/:id/links`: "None — keep both as they are" is the default, and a direction is offered only when the rule is enabled and syncs that way; a sub-task `409` shows the counts and a "Link and mirror N sub-tasks" button that resends the counted pair, with the initial sync and artifacts option the form shows at that moment, and `allowSubtaskMirroring: true`; a returned job is tracked like a push. **Link pairs from CSV** links many existing pairs from a file (`jira_key`, `fresh_ticket_id`; at most 1,000 rows and 1 MB) in a dialog: the file is read and checked in the browser, the pairs are sent 10 per request to [the check](api-reference.md#post-apiintegrationsidlinksbulkcheck), which stores nothing, and after a confirmation the ready ones to [the link](api-reference.md#post-apiintegrationsidlinksbulk), which writes nothing to Jira or Freshworks. A rate limit is waited out, rejected credentials stop the run until the operator goes on, and a CSV report with an outcome per row can be downloaded and used as the next file. An expanded row has **Unlink** with a "Prevent automatic re-creation" checkbox (on by default); a confirmation explains that both records, the pairing comment and note, the remote link and the ID fields stay, that queued and failed jobs and unfinished work are discarded, and what happens with or without suppression ([`POST …/unlink`](api-reference.md#post-apiintegrationsidlinkslinkidunlink)). The page header has a **Pairs / Ignored records** switch (the same radiogroup style as All / Needs attention). **Ignored records** lists the records one rule does not create a counterpart for after an unlink with suppression ([`GET /api/integrations/:id/ignored-records`](api-reference.md#get-apiintegrationsidignored-records)): a rule select (default: the rule the page is narrowed to, else the only rule; none selected shows "Select a rule..."), a client-side search (a Jira key substring, or a ticket id prefix, over the record and its former pair), an All / Jira / Freshworks side filter, and a table in the server order (newest first) with the record (with the Jira issue id, which keeps a moved issue ignored), its side and connection, the former pair (with "also ignored" when the other record of the pair is listed too), the reason and "Ignored since". **Allow re-creation** asks for a confirmation that names the rule and the connection and, for the rule's direction, the risk of a second copy next to the former pair (a rule that does not sync toward that side says it creates nothing unless its direction changes), then sends only `DELETE /api/integrations/:id/ignored-records/:recordId` with the row id and reloads the list; a `404` "Ignored record not found" reloads too and reads "Already removed: ...". Nothing is synced, relinked or written to Jira or Freshworks, and the counterpart's row stays. **Link existing pair** on a row (offered when the row still names its former pair, which a connection change of the rule clears, and the rule has both connections; refused while a link request runs) fills the Link existing pair form with the pair, moves the focus to it and sends nothing; a successful link reloads the view, because it removes both rows. Entering the page shows the pairs; the ignored view loads only when it is opened, when the rule changes and after its own actions (no timer), and a late answer of another rule or a hidden view is dropped.
- **Queue page** (the **Queue** tab, also opened by the "Queue" card, by the health popover's link for a queue problem and by the Inbox's Open queue): a Throughput line chart above the table (completed and failed jobs per hour over the last 24 hours, in local time or UTC as the Local/UTC switch says, from `GET /api/stats/queue-hourly`), then queue jobs by status (Pending, Processing, Completed, Failed, each with its count) from `GET /api/queue`, 50 per page, with the columns Entity, Rule (with Off or Configuration cannot be read under the name), Priority, Type, Attempts (against the job's retry budget once it has retried: 12 for outages and authentication errors), Waiting for and Not before (Pending) or Updated (the other statuses), and Last error. Waiting for lists every hold of a job at once (maintenance, operating schedule, rate limit, connection, record in another run, retry delay, scheduled delay) with the time it ends when it is known, and the job's last deferral is shown under them as history; Last error holds real errors only. Not before is the earliest time the worker may claim the job, not a promised start, and says so when it is moved to the rule's next working window. A hold with no known end offers an action that only opens existing UI: **Open Settings** (maintenance), **Edit rule** (no connection assigned) or **Open Connections** (a connection that is unavailable or cannot be read). Filters: Rule and Priority on every status and, on Pending, Waiting for (including Ready for a worker); they are applied by the server (`integrationId`, `tier`, `hold`), the total and the paging follow them, and they are reset on entering the page; **Clear filters** removes them. Failed jobs have Retry and Dismiss; Pending jobs have neither. Entering the page starts from the first page of the selected status (the health link selects Failed when there are failed jobs, otherwise Pending); the page refreshes every 10 seconds while it is shown and Auto-refresh is on, and stops when the user leaves it.
- **Error hints**: under a stored error the Activity logs (both views), the Link Inspector's Recent syncs, the Inbox (polling items and the jobs of every group) and the Queue page show a one-line hint with a fix button when the error matches a known case: a Jira field not on the edit or create screen (a Jira 400 `cannot be set. It is not on the appropriate screen`, or the editmeta `Editmeta validation: dropped …` skip) opens the rule's Field mappings; a Freshworks 400/422 naming a missing mandatory field (`missing_field`) or a business rule, or a `Validation failed` about a mandatory or required field, opens the Status matrix at **Fields on resolve / close** (and mentions **Bypass mandatory fields** only for a rule on a Freshservice connection with it off); a Jira status the workflow cannot reach (`No Jira transition to status …`: the `SKIPPED` entry of an update or of a new issue's initial status, or the failed job of a sub-task) opens the Status matrix at **Jira transition paths**; an HTTP 401/403 opens the rule's Jira or Freshworks connection (Jira when the error does not say which; for a Jira connection without the API gateway it focuses **Scoped API token / service account**, with it it suggests checking the token's expiry and scopes); an HTTP 429 says that work resumes on its own within 15 minutes and opens the rule's polling interval. The hints are matched in the browser (`src/web/errorHints.ts`) on the classifier's stored text, are fixed wording that never repeats provider text, and only open the existing rule editor or connection dialog (the Sync rules or Connections tab when the rule or connection is not loaded); nothing is sent or saved until the operator saves there ([Project Pitfalls](project-pitfalls.md) section 29).
- **Manual sync** opens from the page header. Select the source, enter a Jira key or Freshworks ticket ID and choose a matching rule. Choose **Run sync** to queue the job. Esc, a backdrop click and **Cancel** close the dialog without sending anything; none of them closes it while the request is being sent. A manual sync bypasses the rule’s schedule and conflict policy. The worker respects the maintenance pause and maintenance windows, even for manual jobs.
- **Bulk Migration View**: Execute historical backfills using Jira JQL and Freshworks query expressions with live dry-run inspection and progress tracking. The task list loads on entering the tab and refreshes every 4 seconds only while a migration is queued, running, pausing or cancelling (see Auto-refresh). The list can pause a running migration, resume a paused or failed one that can go on and retry the failed records of a completed one; the task details list the records with their outcomes and export them as CSV. The **Reconcile links after a restore** card starts a [link reconcile](sync-engine.md#reconcile-links-after-a-restore) of one rule ([restore procedure](deployment.md#restore-procedure)): the **Integration rule** picker lists every rule, enabled ones marked `(enabled)`, and for an enabled rule the action is disabled with the hint "Disable the rule first"; **Since** is an optional `datetime-local` read in the zone of the Local/UTC switch and sent as ISO 8601 ("The time of the backup (backup file names are in UTC); required when the rule was never polled in this database"; left empty, the server starts five minutes before the rule's oldest polling checkpoint). **Reconcile links** asks for confirmation (*Reconcile links*: it links only pairs proven on both records by the pairing comments or the cross-reference fields, writes nothing to Jira or Freshworks, names the window (the formatted date followed by the exact ISO 8601 instant sent), and says that results per record go to Activity logs and that the rule cannot be enabled until the task ends), then sends `POST /api/integrations/:id/reconcile-links`; a refusal shows the server's text, and a start reloads the task list. Reconcile tasks share the list with migrations, marked "Reconcile links", with the rule's direction, "From <window start>" instead of the query, and counts worded "linked" and "need review" (in the details: Linked, Need review, and per record Linked, Skipped, Needs review); "need review" counts records only, so a task whose only errors are task-level ones (an incomplete listing, an unknown bot id) shows them as "N err" in the list and as Errors in the details; they have no **Load into Form / Rerun**, and deleting one says that only the history entry goes and the links it made and its Activity log entries stay.
- **Notifications View**: List all saved failure alert destinations with names, provider, enabled state, severity, and masked webhook URL. Add, edit, delete, and test individual Slack, Teams (Workflows), Discord, Opsgenie, or generic webhook destinations. The legacy Office 365 Connector Teams channel is labelled deprecated, with a "Deprecated" badge on saved destinations and a hint to switch to Microsoft Teams (Workflows). Opsgenie destinations take an API key and region instead of a webhook URL; the key is never shown (leave it empty while editing to keep it). Generic webhook destinations have an optional **Signing secret** field (16 to 256 characters, no spaces) that signs every request with HMAC-SHA256 (headers `X-SyncHub-Timestamp` and `X-SyncHub-Signature`); the secret is never shown, leaving the field empty while editing keeps the saved one, a new value replaces it, and to stop signing the destination is added again without one. The editor's **Sync rules** group has one checkbox per rule (a rule whose configuration cannot be read is listed as "<name> (configuration cannot be read)", and a ticked rule that no longer exists as "Deleted rule" so it can be unticked) and a line that states the result: "No rule ticked: failures of every sync rule are sent" or "Only failures of the N ticked rules are sent". The **System alerts (server crash, failed database backup)** checkbox, ticked by default, decides whether the destination also receives alerts that belong to no rule. Each saved destination shows its routing as one line: "Every sync rule", "N sync rules" or "No existing sync rule (its rules were deleted)", then "· system alerts" or "· no system alerts", and "· signed" when a signing secret is saved. The existing singleton configuration is preserved as one record. The list reloads each time the tab is entered (also from the health popover's Open Notifications and the Inbox's Open notifications), and so does the rule list behind the checkboxes, which is also read again after a destination is saved or deleted. While the saved destinations cannot be read (encrypted while `SETTINGS_ENCRYPTION_KEY` is not set, or not valid), no failure alert is sent: the tab shows the reason in a rose box with **Discard saved destinations** (confirmation *Discard alert destinations*; `POST /api/notifications/discard` replaces them with none, so the webhook URLs are lost) and Add destination is disabled until they are discarded or the service is started with the key again.
- **Connections View**: Add, edit, test and delete named Jira and Freshworks connections (credentials, platform, bot identity). Each connection shows the integrations that use it; deleting one that is in use is refused (409). Secrets are never shown; leave the secret empty while editing to keep the stored one (re-enter it when the Jira URL/email or the Freshworks domain/platform changes). A connection whose stored configuration cannot be read (encrypted while `SETTINGS_ENCRYPTION_KEY` is not set, or not valid) is listed with the status label "Configuration cannot be read" and the reason, without Test, and offers **Replace configuration** and Delete: the dialog (*Replace configuration of Jira connection* or *Freshworks connection*, with an amber note) keeps only the connection name and requires every configuration field again, the secret included; the new configuration is tested before it replaces the stored one, and for a connection with synchronized records the server's 409 is confirmed with *Replace connection configuration* / **Replace configuration**. The rule wizard shows such a connection as a disabled option "<name> (cannot be read)" and never preselects it; a rule that uses it can be saved only disabled. Integrations that have no connections yet show a "No connection" warning in the Sync rules list and are skipped until connections are assigned.
- **Settings View**: Pause or resume sync for maintenance (the **Maintenance pause** card: polling, the queue worker and historical migrations hold, manual pushes are queued, nothing is lost and no retry attempts are used; while paused an amber banner on every tab offers **Resume sync** and the sidebar status reads "Paused for maintenance"), plan, change, cancel and end maintenance windows (the **Maintenance windows** card, whose routes are `/api/settings/maintenance/windows`, `…/preview`, `…/:id` and `…/:id/end`; the list loads on entering the tab, on Refresh, when the browser tab is shown again and, with Auto-refresh on, every 16 seconds; each window in effect also has a banner on every tab), inspect automatic polling per rule and direction in the **Scheduled sync** card (state badge, last cycle with its scan result, checkpoint, last queueing of active and closed pairs, and discovery errors, including `No Jira/Freshworks connection assigned`; while the database does not respond it shows no rows and says the polling status cannot be read), manage log retention, and configure, create and download database backups (download needs `SETTINGS_ENCRYPTION_KEY`).
- **Activity logs View**: Three views, switched with "By ticket" / "Timeline" / "Admin changes" (the first two stored in `localStorage`, `syncHub.logView`; Admin changes only in the URL). *By ticket* (default) shows one row per Jira ⟷ Freshworks pair with its last result, the number of syncs and failures and the last message; a click expands the pair to its runs, where consecutive runs with the same outcome are collapsed into one line with a counter (`×9 · since …`), and a run expands to its log entries. *Timeline* shows one row per run (one processed record, with its retries) in order of activity; a click expands the run to its log entries. Filtering, search and paging happen on the server (`GET /api/logs/runs`): a status switch, a search box (debounced by about 300 ms; a Jira key or `#id` matches the record exactly, other text is a substring over keys, ids, messages and errors), and Integration, Source, Direction and From/To (UTC days, `To` included) controls that apply at once. "Clear filters" appears while any filter is set. Changing a filter starts a new list from the newest runs. The periodic refresh (every 4 seconds, Activity logs tab only, while Auto-refresh is on) keeps older runs and the current cursor when the newest page shares a run with the current list. A nonempty page with no shared run starts a new list with its own cursor. Once the list has loaded for the current filters, an empty refresh preserves the list and cursor, including the cursor of a search continued with **Search older logs**. The 200 newest matching runs are loaded and "Load older" continues below the cursor; because a text search scans a bounded slice of the log per request, a page can come back short or empty while older logs may still match, and the button then reads "Search older logs" ("No matching syncs" is shown only when nothing older matches). **Export** downloads the matching runs (at most 10,000) as CSV or JSON through the API client (`GET /api/logs/export`). Jira keys and Freshworks ids link to the records (a new tab) when the server knows their URL, in both views and in recent activity on Overview; a pair or run with a rule also offers "Synced issues" (opens that page narrowed to the rule and searching the record) and "Preview" (a read-only dry run of the rule for the record); manual pushes stay on the Synced issues page. A run that recorded the rule version it used shows `rule v<N>` in its muted meta line (Timeline, recent activity) and in the Link Inspector's Recent syncs; compare it with the rule's History. The dashboard's recent activity is a separate unfiltered list of the five newest runs. *Admin changes* lists who changed what through the dashboard or the management API, newest first (`GET /api/audit/admin`, 50 per page with **Load older**): time, actor, action (`integration.save`, `connection.update`, ...), resource (a loaded rule by name), outcome (the HTTP status; refused requests are listed too), IP address and the recorded secret-free summary. Its filters (Action, Actor, Resource type, Resource ID, From/To in UTC days) match exact values, suggest the values of the loaded entries and apply with **Apply**; the sync filters, search and export are hidden in this view, and the sync runs are not loaded or refreshed while it is shown (the Admin changes refresh instead). The active tab and the filters are kept in the URL hash, so a view can be bookmarked or shared: `#<tab>`, or `#logs?q=...&status=FAILED&integration=<rule id>&source=MANUAL&direction=FRESH_TO_JIRA&from=YYYY-MM-DD&to=YYYY-MM-DD` with only the filters that are set, or `#logs?view=admin&action=...&actor=...&type=...&resource=...&from=...&to=...` for Admin changes. A valid hash wins over the tab saved in `localStorage` (`syncHub.activeTab`); unknown tabs and invalid values are ignored. A tab change adds a history entry, a filter or view change replaces the current one, and Back/Forward apply the hash to the dashboard (and load the view it names).

---

## 5. `sync-hub` CLI

`sync-hub config export|diff|apply` keeps the integration rules in a file for Git and CI ([`src/cli/configCli.ts`](../src/cli/configCli.ts); workflow and a GitHub Actions example in [Migration Guide](migration.md#declarative-apply-config-as-code)). It is a client of the management API: `GET /api/integrations/export`, [`POST /api/integrations/apply/dry-run`](api-reference.md#post-apiintegrationsapplydry-run) and [`POST /api/integrations/apply`](api-reference.md#post-apiintegrationsapply). Every rule, guard and write stays on the server. `npm run build` compiles it to `dist/cli/syncHub.js` (the `sync-hub` entry of `bin` in `package.json`), and the Docker image contains it at `/app/dist/cli/syncHub.js`.

| Command | What it does |
|---|---|
| `sync-hub config export [file]` | Writes every rule as `{ format, version, integrations }`, JSON indented by 2 spaces with a final newline, to `file`, or to stdout when `file` is omitted or `-`. There is no `exportedAt`, so the same rules always give the same file |
| `sync-hub config diff <file>` | Asks for the plan of `file` (the dry run) and prints it. Exit `0` without changes, `2` with changes, `1` on an error |
| `sync-hub config apply <file>` | Applies `file`: creates or updates its rules by slug, all or nothing, and prints the result. Exit `0` or `1` |

- **Options**: `--url <url>` or `--url=<url>` (the Sync Hub base URL; wins over `SYNC_HUB_URL`), `-h` / `--help`.
- **Environment**: `MANAGEMENT_API_TOKEN`, sent as a bearer token; no argument takes it, so it never appears in a process list or shell history. `SYNC_HUB_URL`, the base URL, default `http://127.0.0.1:3000`. The URL must use `http://` or `https://` and contain no credentials, query or fragment (an address copied from the dashboard ends with its tab, such as `#integrations`: drop it; Axios would otherwise send the request to `/`); a refused URL is never printed.
- **Redirects are not followed**, so the token never reaches another host: a server that answers with a redirect fails with its HTTP status.
- **Exit codes**: `0` success (for `diff`: no changes), `2` (`diff` only) the file changes the rules, `1` everything else: an argument mistake (the message and the usage on stderr), a file that cannot be read, is not JSON or does not contain a JSON object (checked before any request), an HTTP error (`Export failed: HTTP 401: Management API authentication required`, likewise `Diff failed` and `Apply failed`), a server that cannot be reached (`Cannot reach Sync Hub: ECONNREFUSED`), a `200` that is not an export (`Export failed: the response is not an integration export; check the Sync Hub URL`, nothing written) or not an apply result (`Diff failed: the response is not an apply result; check the Sync Hub URL`, likewise `Apply failed`) and a rule that cannot be applied.

`diff` and `apply` print one block per rule of the file, then a summary line. An update lists each changed setting by its rule history label, and a difference of folder or rule tags ([Configuration §3.15](configuration.md#315-folders-and-rule-tags)) as **Folder** (`"Old" → "New"`) and **Rule tags** (`N added, M removed`): scalars as `before → after` (`(none)` when unset), lists as `N added, M removed` (`reordered` when only the order changed, which matters for status and priority mappings: the first match wins), objects as `changed`. `apply` adds the recorded version after each rule it saved:

```text
~ update    itsm-incidents  "ITSM Incidents ⟷ Freshservice"
    Conflict resolution: "LAST_WINS" → "JIRA_WINS"
    Priority mappings: 0 added, 1 removed
+ create    sd-requests  "SD Requests ⟷ Freshservice"
= unchanged dev-bugs  "DEV ⟷ Freshworks"
Plan: 1 to create, 1 to update, 1 unchanged.
```

When a rule cannot be applied (HTTP `409`), every rule is printed and each refused one is marked with its reason; the error goes to stderr and nothing is saved:

```text
~ update    itsm-incidents  "ITSM Incidents ⟷ Freshservice"
    Conflict resolution: "LAST_WINS" → "JIRA_WINS"
! refused   sd-requests  "SD Requests ⟷ Freshservice"
    No Freshworks connection is named "Freshservice Prod"
Error: 1 of 2 integration rules cannot be applied; nothing was saved
```

```bash
# From a checkout after npm run build, against a remote instance
export MANAGEMENT_API_TOKEN=...            # never pass the token as an argument
node dist/cli/syncHub.js config export rules.json --url https://sync.example.com
node dist/cli/syncHub.js config diff rules.json --url https://sync.example.com

# Inside the Compose service: MANAGEMENT_API_TOKEN is already set and the default URL reaches the server
docker compose exec -T jira-freshservice-sync node dist/cli/syncHub.js config export > rules.json
docker compose exec -T jira-freshservice-sync node dist/cli/syncHub.js config diff /dev/stdin < rules.json
docker compose exec -T jira-freshservice-sync node dist/cli/syncHub.js config apply /dev/stdin < rules.json
```

`-T` keeps Compose from allocating a terminal, so the exported file and the piped input pass unchanged. A file argument is read inside the container, hence `/dev/stdin` for a file on the host.
