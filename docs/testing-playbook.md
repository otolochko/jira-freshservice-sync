# How to test Jira ⟷ Freshworks Sync Hub

This guide covers changes to synchronization, the API, SQLite, the dashboard and the live runner. For an overview of the three historical verification suites, see the [Testing & Verification Guide](testing.md). For setup of real test instances, see [Live Testing](live-testing.md).

For end-to-end checks with test tenants, see [Live and manual testing](#live-and-manual-testing).

## Local runs and CI

Run commands from the repository root. Use the Node.js version in [`.nvmrc`](../.nvmrc). `better-sqlite3` has a native module, so run `npm ci` after changing Node.js versions if the module was built for a different version.

| Command | What it checks |
|---|---|
| `npm ci` | Installs dependencies from the lockfile. |
| `npm test` | Builds Tailwind and TypeScript, runs `dist/tests/*.test.js`, then `scripts/*.test.mjs`. The second stage does not run if the first fails. |
| `npm run test:freshdesk` | Runs the offline Jira–Freshdesk scenarios. |
| `npm run test:freshservice` | Runs the offline Jira–Freshservice scenarios. |
| `npm run test:aio -- offline freshdesk <cycle-key>` | Runs the Freshdesk offline suite and imports its results into AIO Tests. Use `freshservice` for the other platform. |
| `npm run test:aio -- live <path-to-run.json> <cycle-key>` | Imports a completed live runner report into AIO Tests. |
| `npm run lint` | Checks ESLint rules, including promise handling. |
| `node --import tsx --test src/tests/commentEdits.test.ts` | Quickly runs one source TypeScript suite. Run `npm test` to check types and compiled code. |
| `node --enable-source-maps --test --test-name-pattern='missing' dist/tests/commentEdits.test.js` | Runs selected scenarios after `npm run build` and reports positions in the source TypeScript. |
| `node --test scripts/*.test.mjs` | Runs the live runner helper unit tests separately. |
| `npm run test:coverage` | Reports line, branch and function coverage for compiled code loaded by the `dist/tests` suites. Also inspect unloaded modules for gaps. |
| `node scripts/test-live.mjs --list` | Lists live scenarios without reading credentials or contacting providers. |

Automated tests use fake providers, in-memory SQLite or temporary files. `requestTargets.test.ts` and `serverLifecycle.test.ts` open ephemeral TCP ports on `127.0.0.1`. If the environment returns `listen EPERM`, repeat the full run in an environment with loopback access. To isolate a flaky test, repeat its file and then the full suite. `--test-concurrency=1` can help distinguish a timing or shared-state problem from a stable regression.

## AIO Tests reporting

Set `AIO_TESTS_API_TOKEN`, `AIO_API_URL` and `AIO_PROJECT_KEY` in the environment or the ignored `.env.live-test` file. Use the regional API URL shown under AIO Tests **My Settings → API Token**, including `/aio-tcms/api/v1`. The AIO token is separate from Jira and Freshworks credentials.

The import commands require an existing cycle key. The first import creates missing cases and subsequent imports add runs to the same cases using platform-specific automation keys. Renaming a test changes its automation key and may create a new case. The offline command runs the suite and imports its results even when tests fail. It exits nonzero for a failed test or incomplete import.

The live runner writes `run.json` under `.artifacts/live-tests/<run>/`. Pass that file to the live import command after the run finishes. Live imports preserve each check's passed, failed or skipped status and add an overall result. Provider IDs, error details and local artifact paths stay in the local report. AIO may display skipped results as **Not Run**. Each import creates new runs, so avoid reimporting the same report unless another execution record is intended.

The GitHub Actions workflow can publish the two offline suites on pushes to `main`. Configure the repository secret `AIO_TESTS_API_TOKEN` and repository variables `AIO_API_URL`, `AIO_PROJECT_KEY`, `AIO_FRESHDESK_CYCLE` and `AIO_FRESHSERVICE_CYCLE`. If the token is absent, the upload step skips. Pull requests never receive or use the token. The live runner remains an explicit sandbox operation and is imported separately.

[GitHub Actions](../.github/workflows/test.yml) checks pull requests and pushes to `main` with dependency installation, lint, `npm audit --omit=dev --audit-level=high` and `npm test`. A separate job builds the Docker image and waits for the container health check. Measure coverage locally with the separate command. The standard report covers execution in Node.js test processes. `src/server.ts` runs in a separate child process, and dashboard JavaScript runs in VM tests. The report also excludes `scripts/*.test.mjs`.

## Automated suite map

The table lists TypeScript suite names without the `.test.ts` suffix. Open the [`src/tests` directory](../src/tests/) and select suites for the behavior being changed. For changes across module boundaries, run adjacent suites as well. For example, run `polling`, `queuePriority` and `sync` when changing polling job creation.

| Area | Existing coverage | Suites |
|---|---|---|
| Jira–Freshdesk | Issue and ticket creation in both directions, configurable ticket type, category and group mapping, reverse delivery without an echo, and ticket field choices | [`jiraFreshdesk`](../src/tests/jiraFreshdesk.test.ts) |
| Jira–Freshservice | Issue and incident creation in both directions, category, group and workspace mapping, reverse delivery without an echo, catalog Service Request rejection, and ticket form fields | [`jiraFreshservice`](../src/tests/jiraFreshservice.test.ts) |
| Management API and startup | Health, bearer token, validation, statistics, server startup and shutdown, isolated clients, export and native import, rule deletion, operator decisions on creation intents, manual link and unlink, same-site refusals, the Inbox (grouping, counting each failed job once, read-only whitelist), listing, testing and replacing connections that cannot be read and saving their rules disabled | `api`, `apiHardening`, `apiManualLink`, `apiMigrationLinks`, `apiSurface`, `apiUnlinkLive`, `connections`, `creationIntentApi`, `dailyStats`, `deleteIntegrationCleanup`, `inbox`, `inboxApi`, `integrationTransfer`, `queueHourlyStats`, `requestTargets`, `serverLifecycle` |
| SQLite and logging | Schema upgrades and rollback, encryption (also a new key after a lost one), retention and dashboard setting, run grouping, error attribution and removal of secrets from logs | `failedLogIntegration`, `logRedaction`, `logRuns`, `retention`, `retentionSetting`, `schemaMigration`, `settingsEncryption`, `syncLogErrorSanitizing` |
| Polling, queue and historical migration | Checkpoints and window rereads, directions and UTC schedules, Poll Now requests, priority, retry, per-site rate limits and pacing, the maintenance pause, crash recovery, watchdog, deferral, migration pagination and cancellation | `linkedSweep`, `maintenancePause`, `migrationEngine`, `observability`, `pollNow`, `polling`, `pollingRobustness`, `queueConnectionDeferral`, `queueCrashRecovery`, `queueMigration`, `queuePriority`, `queueRetryApi`, `queueRetryPolicy`, `queueWatchdog`, `scheduleAndSettings` |
| Creation, updates and anti-loop | Both directions, pair locking, conflicts, reversion to a previous value, moved and missing records, no second counterpart through another connection to the same site, recovery after lost responses or incomplete writes | `checksumReversion`, `conflictStrategies`, `connections`, `creationMarkerCleanup`, `creationRecovery`, `descriptionRecovery`, `lastWinsConflict`, `lockRelease`, `manualLinkEngine`, `missingRemote`, `missingRemoteProbe`, `movedJiraIssue`, `postCreateResume`, `recoveryFollowupFilters`, `sync` |
| Mappings, routing and import | Standard and custom fields, statuses, users, filters, creation and updates, configuration changes, Freshworks resolution fields and external format import | `advancedFeaturesVerification`, `externalConfigImporter`, `externalImportVerification`, `fieldMappingEdgeCases`, `forwardAliases`, `forwardCreationControls`, `freshResolveFields`, `freshRouting`, `jiraRoutingAndDeferral`, `jiraSystemMappings`, `mappingResync`, `standardFields`, `triggerFilterGroups`, `userStatusMapping` |
| Comments, descriptions, attachments and tasks | ADF/HTML formatting, duplicate prevention, edits, privacy, media attachment matching, description image round trips and provider rewrites, partial failure recovery and child tasks | `adfHelper`, `commentAntiLoop`, `commentEdits`, `commentFormatting`, `descriptionInlineImages`, `descriptionPlaceholderEcho`, `descriptionRejectedImages`, `freshInlineImages`, `inlineAttachmentMetadata`, `inlineImageDedup`, `inlineImageUrls`, `inlineMediaComments`, `inlinePrivacy`, `resyncTransferredImage`, `sideEffectRecovery`, `taskSync` |
| Provider clients | Metadata, local serialization, polling requests, comments, error handling and attachment downloads with fake transport | `attachmentDownloader`, `clientReuse`, `freshClient`, `freshPayload`, `jiraClient`, `resilienceVerification` |
| Notifications and dashboard | Message formats, fanout, deduplication, settings, saved destinations that cannot be read (routes, discard, health and Inbox, an alert that never rejects) and VM checks of dashboard behavior, its requests and assets | `alertPayloads`, `alertService`, `dashboardAlerts`, `dashboardApiClient`, `dashboardAssets`, `dashboardBindings`, `dashboardConfirm`, `dashboardConnections`, `dashboardFreshRouting`, `dashboardHealth`, `dashboardInbox`, `dashboardLineChart`, `dashboardLinkStatus`, `dashboardManualLink`, `dashboardPollNow`, `dashboardShape`, `dashboardTriggerFilters`, `dashboardWizardGuard`, `dashboardWriteSafety`, `notificationCollection`, `unreadableNotifications` |
| Live runner helpers | Selection of saved connections, comment and mapping scenarios, media checks, sandbox profile and lock | [`live-media-checks.test.mjs`](../scripts/live-media-checks.test.mjs), [`live-connections.test.mjs`](../scripts/live-connections.test.mjs), [`live-comment-checks.test.mjs`](../scripts/live-comment-checks.test.mjs), [`live-field-checks.test.mjs`](../scripts/live-field-checks.test.mjs), [`live-test-profile.test.mjs`](../scripts/live-test-profile.test.mjs) |

[`descriptionInlineImages.test.ts`](../src/tests/descriptionInlineImages.test.ts) covers description images in both directions. The fake-provider scenarios verify saved attachment IDs and hashes, provider readback snapshots, preservation of concurrent edits, and replay without extra uploads or echo writes. The lookup regressions verify that a placeholder can reuse a uniquely identified attachment already shown in the Jira description, and that legacy Freshworks recovery selects files from a note marked for the same transfer. The suite also checks ambiguous labels, transient Jira media lookup errors, disabled inline sync, and Freshdesk embedding. Use the [live media checks](live-testing.md#attachments-and-inline-images) for provider API behavior in the sandbox.

## Adding a regression test

1. Choose the level at which the defect is observable. Call a pure function directly. For an HTTP contract, use `app.inject` with `apiRoutes` and SQLite, as in [`integrationTransfer.test.ts`](../src/tests/integrationTransfer.test.ts). For sync behavior, use `SyncEngine`, real SQLite and fake providers. Put real HTTP transport or process checks in a local loopback fixture.
2. Create independent scenario data. For a rule with connections, use [`helpers/connections.ts`](../src/tests/helpers/connections.ts). For crash and restart, create a separate temporary directory and reopen the database file. To check connection scope, use two connection pairs to different sites (distinct `baseUrl` and `domain`) with the same Jira key and Freshworks ID; connections to the same site share one identity ([Project Pitfalls §18](project-pitfalls.md)). Register resource cleanup with `t.after` or `finally` immediately after creation.
3. Record the state before the call, then check the result and observable side effects. For HTTP, check status, body and SQLite state. For provider writes, check call count, target ID, payload and absence of extra creation. For retry, check job state, attempt count and next run time. For recovery, check state after a retry and the absence of a second POST.
4. Use a controlled clock or explicit timestamps for time. Coordinate races with promises, as in the drain tests. For an endpoint that confirms the absence of a provider record, use separate fixtures for `404`, a successful read and a transient error. For a negative delivery test, first prove the request reached the intended destination.
5. Verify that the test fails for the expected reason under the old behavior or a targeted change to the state under test. Then run adjacent suites, `npm run lint` and `npm test`. When renaming or deleting a test, refresh the local `dist` build so an old `.test.js` does not enter the run.

| Change | Cases to check |
|---|---|
| Mapping or payload | Creation and updates, both applicable directions, `null`/missing/empty values, legacy rules, and provider payload type and shape. For example, compare a numeric ID sent with the expected number. |
| Idempotency or recovery | Success, an undelivered operation, a lost response after remote commit, local write failure, repetition of the same event and restart. Observe the intent, link, queue and number of provider records. |
| Polling or migration pagination | Two partially overlapping pages, failure midway, repeated cursor, empty final page and empty non-final page. Check that retries do not duplicate work, the checkpoint reflects durable enqueue and an incomplete historical migration has a visible outcome. |
| Comments, descriptions, attachments and tasks | Both directions, public and private copies, visibility changes, unavailable targets, redelivery, correct bytes and exact target record. For private data, check that nothing is written to the public side and secrets are absent from logs. For description images, also check stored provider representations, attachment reuse and a round trip without echo writes. |
| SQLite schema or cleanup | Fresh creation, upgrade from an older version, foreign keys, rollback, rerun, and links and history of a neighboring connection. Use a temporary disk-backed database when WAL or restart matters. |
| Dashboard | Add a VM logic test where appropriate. In a browser, check authorization, tab navigation, initial and dynamic display, validation, save, reload and API error handling. Inspect the browser console and HTTP requests. |

## Gaps found during the audit

The initial audit on Node.js `22.23.4` passed 673 application tests and 14 helper-script tests. Its application report showed 93.43% line, 89.56% branch and 92.62% function coverage. Line coverage for `JiraClient` was 60.05%, `FreshClient` 82.68% and the management API 84.88%. These are historical results and depend on the revision and run. Use a fresh report to find uncovered branches, and use the table below to assess behavior and consequences.

During that audit, two checks were strengthened. Comment edit tests after `404` now check the hash update, a single PUT, no recreation and one `SKIPPED` entry in both directions. Replacing the hash write with a no-op in the test process caused both scenarios to fail. The redirect test now verifies that the initial webhook received the request before checking that no redirect was followed.

Priority reflects the consequences of a regression for an operator. Reproduced historical migration scenarios should receive regression tests alongside a fix.

| Priority | Coverage to add | Passing criterion |
|---|---|---|
| High | Historical Jira migration with a repeated cursor and an empty non-final page. With a fake Jira client, [`migrationEngine.ts`](../src/services/migration/migrationEngine.ts) requested the same cursor again and processed one issue twice. In a separate scenario it marked the task `COMPLETED` without errors after 1 of 3 reported records. The cursor test in [`queueMigration.test.ts`](../src/tests/queueMigration.test.ts) supplies two different pages. | A finite number of requests, no repeated migration of the same records, and an explicit error or diagnostic for an incomplete result. |
| High | HTTP contracts for `GET /api/integrations/:id/links` and `DELETE /api/integrations/:id/links/:linkId`. The live runner uses these routes to find and clean up a pair. | Search with exactly one ID within the rule. Deletion preserves the pair and jobs when a lock is active, a record exists or the provider response is uncertain. Allowed cleanup changes only the intended pair. |
| High | A direct test of `JiraClient.findCreationMarker`. Existing recovery scenarios stub the search function. | Exact matching across multiple pages, correct result identity and a visible error for a repeated cursor, ambiguity or incomplete search. No match is returned only after a complete scan. |
| Medium | HTTP test for external import at `/api/integrations/import/external`. Native transfer has a separate suite, while the external format is mostly tested at importer level. Also cover `migration/dry-run`, successful `migration/start`, and list/delete/clear of history. | External import preserves existing connections when updating a rule, handles unlinked rules correctly and does not write part of a batch on validation failure. Migration API responses and sanitized errors are correct. |
| Medium | Provider contracts in `JiraClient` and `FreshClient`, including editmeta, REST paths and request shapes, Freshservice/Freshdesk differences and pagination termination. `resilienceVerification` seeds the editmeta cache directly. | Tests through the public client API verify the method, path, parameters, payload and behavior on incomplete or unexpected responses. |
| Medium | Live runner orchestration with fake management API and clients. In a historical isolated script coverage report, `test-live.mjs` had 15.54% line coverage, while three helper modules each exceeded 95%. | An unknown creation outcome or running job defers cleanup. Once the outcome is confirmed, records from that run are deleted. A skipped required scenario fails the sandbox run. |
| Medium | A real browser smoke test for the dashboard. [`dashboardBindings.test.ts`](../src/tests/dashboardBindings.test.ts) checks `x-model` and `x-show` outside templates in a VM and that every function the markup calls exists in its scope; the manual check below covers the rest. | A browser opens key tabs and dialogs and saves settings. Alpine errors, missing fields and broken bindings are detected. |
| Medium | Checkpoint behavior after a partial failure while writing the queue. Current polling tests cover discovery failures and interrupted cycles. | The checkpoint stays at its previous position until durable enqueue. A retry safely adds missed jobs without duplicating saved ones. |
| Lower | Time boundaries for alert deduplication and rate limits, the first retention purge, and shutdown while the queue is active. | A controlled clock or confirmed active job proves the intended branch ran. Tests check SQLite and delivery results alongside process state. |

## Live and manual testing

**Dashboard browser check** (after changes to `src/web`, `public/index.html` or the security headers), on a temporary server over a copy of the sandbox database (see [Live Testing](live-testing.md)):

1. `/login` and `/` show no Content Security Policy violation in the console; light mode does not flash dark on either page; `?expired=1` shows the banner; a wrong token and a sign-in work.
2. One `GET /api/session` per load, each initial request once, `/api/stats` every 4 s, health about every 16 s, nothing while the tab is hidden.
3. Every tab in both themes; the charts (hover, keyboard, range); Synced issues (search, push and unlink cancelled send nothing, the link form); every wizard stage; the dialogs, also closed by clicking the backdrop; a confirmation answered with Esc, the backdrop or Cancel sends nothing, and one asked from the wizard (template over edits, Clear mappings) or the connection dialog (site change) opens above it.
4. Inbox: the badge appears with the first item and disappears when the last one is handled (within about 16 s), also on the mobile tab bar; act on one item per group (Retry and Dismiss a job, Resolve with a wrong target shows the refusal inline, a cancelled push, Unlink or Retire pair sends nothing, Edit rule and Edit connection open the wizard and the dialog); `GET /api/inbox` is requested only while the tab is shown.
5. Tab, sidebar, theme, chart range and log view survive a reload; deleting the session cookie redirects once to `/login?expired=1`.
6. Stored credentials that cannot be read (a copy saved with `SETTINGS_ENCRYPTION_KEY`, started without it): the Connections tab loads and lists each such connection with "Configuration cannot be read" and its reason, without Test; **Replace configuration** opens a dialog with only the name filled in and the amber note that refuses a save without the secret, and for a connection with synced pairs asks *Replace connection configuration* before it is saved; the wizard shows the connection as a disabled "(cannot be read)" option, and a rule using it can be switched off but not on (the toast carries the 409 reason). The Alerts tab shows the reason in a rose box with **Discard saved destinations** and a disabled Add alert; the health popover's Open Alerts and the Inbox's Open alerts lead there, and a confirmed discard removes the health problem and the Inbox item and enables Add alert.

The repository provides a `sandbox` service in [`docker-compose.live-test.yml`](../docker-compose.live-test.yml). Its dashboard is available at `http://127.0.0.1:3001` after startup. The container uses a separate `data/live-test/sync.db` database. The ignored `.env.live-test` profile selects the enabled rule and verifies its Jira and Freshworks targets. Follow [Initial setup](live-testing.md#initial-setup) to configure a new environment.

From the repository root, update the container to the current checkout and run the live runner from the host.

```bash
docker compose -f docker-compose.live-test.yml up -d --build
npm run test:live:sandbox
```

The runner creates test records and checks pairing, automatic polling, updates in both directions, job retry without duplication, attachments, priorities and statuses. To inspect created records manually, run `npm run test:live:sandbox -- --keep`. Results are in `.artifacts/live-tests/<run>/run.json`. Review `checks`, reasons for `skipped`, `requiredChecksPassed` and `cleanup`.

For Freshdesk, configure its own rule and select its tenant and Jira project in the sandbox profile. Use `npm run test:live:sandbox -- --platform freshdesk` to confirm the platform for that run. For a separate test Hub, use `npm run test:live` with [explicit platform, integration and connection selection](live-testing.md#running-against-an-existing-hub). In the existing-Hub profile, exit code `0` can include skipped scenarios.

After changing comments, use [separate Jira and Freshworks test authors](live-testing.md#test-accounts-for-comments) to check visibility, edits and duplicate prevention. For inline media, also check attachments from the native editor because the metadata scenario uses synthetic HTML. The Freshservice sandbox requires both URL and API attachment downloads. Freshdesk requires a download through the attachment URL returned by the provider. Assess Jira Data Center support separately because the client targets Jira REST v3.
