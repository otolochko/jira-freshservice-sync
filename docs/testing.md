# Testing & Verification Guide

This document describes the testing infrastructure, verification test suites, and procedures for validating the **Jira ⟷ Freshworks (Freshservice/Freshdesk)** synchronization engine.

For the full regression-suite map, coverage audit, and guidance on adding tests, see the [Testing Playbook](testing-playbook.md).


Run `npm test` for a fresh TypeScript build, regression tests in `src/tests/`, and the three verification suites (`externalImportVerification`, `advancedFeaturesVerification`, `resilienceVerification`), which are node:test suites under `src/tests/` run together with the rest by `npm test`. Tests use isolated SQLite databases and mocked HTTP clients; they do not call production services.

---

## 1. Test Infrastructure

The project utilizes a lightweight, native testing framework combining Node.js standard libraries and TypeScript direct execution:

* **Node.js Test Runner**: Built into Node.js (`node --test`), enabling test execution without heavy third-party runners like Jest or Mocha.
* **TypeScript Execution (`tsx`)**: `tsx` (TypeScript Execute) runs TypeScript files directly without requiring a pre-compilation step, facilitating fast test cycles during development.
* **Isolated Databases**: Tests use `AppDatabase(':memory:')` or temporary database files, including disk-backed restart/persistence coverage. They do not use the application database.
* **Mock Clients**: Tests mock `JiraClient` and `FreshClient` interfaces to verify network payloads, attachment downloads, and API transformations without requiring active network credentials or remote API calls.
* **Strict Assertion Library (`node:assert`)**: Utilizes Node's strict assertion methods (`assert.strictEqual`, `assert.deepStrictEqual`, `assert.ok`) to catch subtle data mismatches, property regressions, and type differences.

### Test Scripts in `package.json`

```json
{
  "scripts": {
    "build": "npm run build:css && npm run build:web && tsc -p tsconfig.json",
    "start": "node dist/server.js",
    "dev": "tsx watch src/server.ts",
    "test": "npm run build && node --test dist/tests/*.test.js && node --test scripts/*.test.mjs"
  }
}
```

---

## Coverage

`npm run test:coverage` builds and runs the compiled suite with Node's built-in coverage (`--experimental-test-coverage`), excluding the test files themselves, and prints per-file line, branch and function coverage. `src/server.ts` is exercised by `serverLifecycle.test.ts` in a child process, so it does not appear in the in-process report.

## Continuous Integration

[`.github/workflows/test.yml`](../.github/workflows/test.yml) runs on every pull request and on pushes to `main`: `npm ci`, `npm run lint` (ESLint correctness rules, including type-aware promise checks), `npm audit --omit=dev --audit-level=high`, `npm test`, and a separate job that builds the Docker image and waits for the container's health check. [`.github/dependabot.yml`](../.github/dependabot.yml) proposes npm (weekly), GitHub Actions and Docker base-image (monthly) updates.

## Regression Suites (`src/tests/`)

| File | Main coverage |
|---|---|
| `notificationCollection.test.ts` | Legacy migration, encrypted persistence, notification CRUD/secrets, selected test delivery, fanout isolation and independent budgets |
| `unreadableNotifications.test.ts` | Saved alert destinations that cannot be read (JFSHD-142): `GET /api/notifications` answers `{ notifications: [], unreadable: true, error }` and every other notification route 409 with the fixed reason, writing nothing; `POST /api/notifications/discard` replaces them with none, after which destinations can be added, and answers 409 while they can be read; destinations saved with a key are `KEY_MISSING` after a restart without it and read again with it; a value that does not decrypt or parse (with or without the key) and stored values of another shape (a JSON string or number, an element that is not an object with a string `id`, a non-string `webhookUrl` or `signingSecret`, `integrationIds` that are not an array of strings) are `DAMAGED`, never overwritten and never quoted; the legacy singleton still upgrades, while an empty legacy value, JSON `null` and a missing row read as none; `sendFailureAlert` resolves false and logs the reason once until the destinations load again (also for an unexpected load failure); one `alerts` health problem, also while paused, and one `ALERTS_UNREADABLE` Inbox system error, also through `GET /api/health/details` and `GET /api/inbox` without the stored text; a sync handler failure in either direction still rethrows its own error |
| `notificationRouting.test.ts` | REST contract of alert routing and webhook signing (JFSHD-130, [Project Pitfalls §34, §38](project-pitfalls.md)): a destination created with `integrationIds` (trimmed, deduplicated), `includeSystemAlerts` and a `signingSecret`, with no response of create, list, read or update carrying the secret or any key other than `signingSecretConfigured`; a destination created without them answering the defaults (`[]`, `true`, `false`) and storing none of the three fields; `PUT` keeping the stored routing when the body omits it and replacing only the routing field it sends; a blank signing secret kept, a new one replacing it and a channel change dropping it for good; only a generic webhook storing a secret on create; an invalid secret answering 400 with the fixed message that never quotes it, on create and update; rule ids validated by shape only (an id without a rule is accepted); the legacy `POST /api/settings/notifications` keeping the routing of the first destination, dropping its signing secret and never returning it; with an encryption key the database file holding neither the signing secret nor the webhook URL; alerts reaching only the destinations routed to them, and a deleted rule's id staying in the destination |
| `dashboardAlerts.test.ts` | Saved notification list, create/edit/delete/test actions, false preference preservation and validation feedback; destinations that cannot be read (JFSHD-142): the reason shown from the list answer and cleared by a readable one, Add destination disabled, **Discard saved destinations** asked first (declining sends nothing) then posted with the list and health reloaded, a refused discard (a 409 reloads the list), the markup, and a save refused with 409 showing the server reason; routing and signing (JFSHD-130): a generic webhook saved with its ticked rules, the system-alert choice and the signing secret, every other provider sending its routing but never a signing secret, the routing sent on every save (an untouched destination as every rule with system alerts, every rule unticked as an empty list), an edit copying the record's routing and never showing its secret, the rule checkboxes (every rule, unreadable ones marked, ticked ids of deleted rules offered for unticking), the line under them, the routing summary of a saved destination that does not count deleted rules, a refused signing secret or routing naming the field without repeating the typed secret, and the markup (the password field of the generic webhook only, the checkboxes for every provider, the routing line and the signed marker) |
| `dashboardFreshRouting.test.ts` | Routing metadata for the selected Freshworks connection, stale response handling, saved values, optional dropdowns, and the truncated-list notes of projects, groups and departments |
| `descriptionInlineImages.test.ts` | Description media in both directions, attachment provenance and deduplication, provider readback snapshots, concurrent edits, and replay without echo writes |
| `descriptionRejectedImages.test.ts` | Freshworks description images rejected by the download policy: omitted in Jira without blocking creation/update, no echo, original `<img>` restored on Jira-side edits and forced resync (also with `syncInlineImages` switched off after the creation) |
| `descriptionPlaceholderEcho.test.ts` | Real engine, worker and API routes with fake clients (JFSHD-100): Jira holding only the `[Image: X]` text a Freshworks -> Jira write left for an untransferred image is not written over the Freshworks `<img>` (resume from Jira on Freshservice and Freshdesk, `syncInlineImages` on and off, alt text, image in a link, no alt, `FRESH_WINS`; lost creation response with a Jira retitle and a later Resync; a mixed `[Image omitted]` description under a forced Resync), the rule preview agrees, no echo in later polls, genuine Jira edits and descriptions without images unchanged, and the known remainders (a Jira edit next to the text, or a Freshworks edit during review before a resume from Jira, replaces the image) pinned |
| `resyncTransferredImage.test.ts` | Real engine, worker and API routes with fake clients (JFSHD-103, JFSHD-105): after a Freshworks description image was transferred to Jira as a media node, two forced Resyncs from Jira write no Freshworks description and upload nothing (Freshservice and Freshdesk; alt, no alt, alt without `data-id`, neither; `JIRA_WINS`; Jira dropping the media alt; `syncInlineImages` switched off; resume from Jira; pairs with provider metadata transferred before the fix; Freshdesk `?token=` and CDN image URLs without `data-id` tied through the ticket attachments; no provider metadata via creation, a retried initial status transition, an update that adds an image, and `pendingJiraDescription` repair), the rule preview agrees, no echo in later polls; guards for Jira-origin pairs, text edits, image removal and replacement, an image inside a link; JFSHD-105: an image next to text in one block (image first, middle and last, both platforms, images on and switched off) and other shapes (the Freshdesk editor block, an image alone or next to text in a list item, a table cell, a blockquote, two images in one block, a block styled bold) stay quiet and the preview agrees; a genuine Jira edit is written once and keeps every original `<img>` byte for byte, with no upload or private-note copy (13 shapes on both platforms, images on and off; the same image twice; Freshdesk `?token=` images with metadata (page URLs) and without (kept as read); no provider metadata; a Jira-origin pair with images off); guards for a native Jira image in a list item, edits and blank-line-only edits next to a split image, removal (also of an image Jira holds as text) with images on and off, replacement, a swap or replacement among images without alt or with the same alt, and a copy replaced by a new Jira upload of the same filename (also with `syncAttachments` on and a poll that sends the upload to Freshworks before the edit, and with an image list recorded without Jira attachment ids); an image list recorded without Jira attachment ids still restores a copy without provider metadata; with images off, rule Resyncs from Freshworks after a Jira edit, and under `FRESH_WINS` right after the creation, write nothing to Jira, the Freshworks -> Jira preview agrees and the next edit keeps the `<img>` (also an `[Image omitted]` logo alone, next to a transferred image and next to an image inside a block of text, and a Jira-origin pair), while a Freshworks change next to the logo (text, the logo removed, replaced, added twice, the images reordered, an image added) is still written; with images off a Freshworks text edit keeps the copy the registry ties as its media node and writes the logo as text (JFSHD-146); an image next to text, also in a list item, beside an `[Image omitted]` logo in another block or the same one (a logo with alt and images off, without and with alt with images on) stays quiet under forced Resyncs from Jira and the preview agrees, with images off also under rule Resyncs from Freshworks (`FRESH_WINS`), while a Jira edit next to the logo (a blank paragraph, text, the logo moved or removed) is written once and keeps the tags; unit tests for `imagesAsPlaceholders` (`transferred`), `transferredDescriptionImages`, the image keys, `descriptionAsWrittenToJira` against the write's output, `restoreTransferredImages` (also ` src=` inside other attribute values, single quotes, unquoted and uppercase `src`), `omittedImagesAsPlaceholders`, and `freshDescriptionToWrite` (split shapes, false positives including blank-line edits, restoration limits including a new attachment under the copy's filename that the registry recorded, non-string mapped values) |
| `jiraOriginImageResync.test.ts` | Real engine, worker and API routes with fake clients and the real download policy (JFSHD-104): a Jira-origin pair whose description image the Jira → Freshworks transfer embedded in Freshworks (`/helpdesk/attachments/<id>` page URL, no `data-id`, the copy in a note) on Freshdesk and Freshservice; the registry row ties it; ordinary polls stay quiet; two forced Freshworks → Jira resyncs through `POST /api/integrations/:id/links/:linkId/resync` and rule resyncs under `FRESH_WINS` write nothing to Jira, with images on and off, and the rule preview agrees; a Freshworks edit next to the image is written once and keeps the source media node with images on and off (images off since JFSHD-146: no download or upload, quiet echo polls, preview and two forced resyncs afterwards), and with images off a copy Jira no longer shows is not embedded again and an untied image added in Freshworks is written as text |
| `api.test.ts` | Management authentication, public health, removed inbound routes, input validation, preserved integration filters/pairing settings/polling interval |
| `apiSurface.test.ts` | Settings and notification secrets never returned, the integration lifecycle, resync and manual sync validation and integration selection, stats and log paging; one corrupt rule row (JFSHD-140): `GET /api/integrations` lists it in `invalid` with summary counts, the export and the manual-sync candidates leave it out, `GET /api/links` gives its pair no rule name, `DELETE` removes it, and no answer quotes the stored text |
| `observability.test.ts` | `buildHealthReport` (polling errors and staleness, directions no longer polled, the operating schedule, failed and old due jobs, rate-limit pauses, backups, the database probe and size), `renderMetrics` exposition text, outcome counters and polling gauges only for the directions a parsed rule polls (JFSHD-141), authentication of `/api/health/details` and `/api/metrics`; a corrupt integration row is one `rules` problem with its fixed text while metrics still render (JFSHD-140) |
| `jiraClient.test.ts` | Server-side JQL matching, paginated comments/visibility, numeric and HTTP-date `Retry-After`, paged project list (`/project/search`, page cap, Data Center fallback, 60-second cache) |
| `freshClient.test.ts` | Domain normalization, platform ticket URLs, connection-test fallbacks, metadata (paged agents, groups and departments, page cap, 60-second cache) and user lookup |
| `polling.test.ts` | Durable per-direction checkpoints, overlapping-window deduplication, pagination, retry cooldowns, restart recovery, shutdown drain, routing, scheduled discovery and queue dispatch |
| `pollingRobustness.test.ts` | Isolation in a polling pass: an invalid cursor, a corrupt integration skipped and logged once, legacy Jira keyset paging, the direction budget, repeated failures logged once and alerted at the threshold, capped 429 pauses per site; a rule whose connection cannot be read (damaged, or encrypted without the key) gets the fixed `… cannot be read: …` reason with the 60 s backoff, health problems and Inbox items while later rules are still polled, and no stored text anywhere; a client that cannot be built for another reason (a readable configuration without a site) gets `Jira or Freshworks connection cannot be read` the same way (JFSHD-139) |
| `queueConnectionDeferral.test.ts` | Sync jobs of a rule without usable connections postponed by 60 s without an attempt, a missing connection row, the job running once connections are assigned, a deleted integration failing as before; a job of a rule whose connection cannot be read postponed the same way with the fixed reason as `last_error`; after such a deferral the worker goes straight on, so a healthy rule's background job runs in the same burst while the broken rule's jobs keep their attempts; any other `getClients` failure takes the normal retry path (an attempt used, outcome `retried`) (JFSHD-139) |
| `queueConcurrency.test.ts` | The concurrent queue worker (JFSHD-124): `QUEUE_CONCURRENCY` parsing and invalid `concurrency` refused, three jobs at once and the fourth when a slot frees, one at a time with concurrency 1, `stop()` draining every running slot, a `start()` during a drain not giving a slot a second chain, one watchdog trip with two slots terminating once, each job logging under its own run while slots interleave, a busy record postponed without an attempt and longer each time until the waits add up to more than twice the watchdog (time unclaimable for other reasons does not count, and any other outcome ends the wait), at most N−1 sweep jobs with a slot kept for a manual sync (no cap with concurrency 1), round-robin across integrations, a freed slot going to the rule with fewer running jobs, and a running record's follow-up waiting for it |
| `queueFairness.test.ts` | Queue tiers and the fair claim (JFSHD-124): the tier of every enqueue path (manual sync, discovery, sweep, bulk resync, manual link, creation-intent resolve and reject), raising but never lowering a waiting job, the plain claim order, round-robin across integrations, fewer running jobs first, strict tiers, a running record's follow-up skipped, the background cap, `integration_id` on claims, the remap of older priorities and the `integration_id` backfill on open, and claim speed with 20k waiting rows |
| `staleSourceRead.test.ts` | Read-before-lock guards (JFSHD-124): a held pair or new-record lock rejects both handlers with `RecordBusyError` before any read, log entry or alert; a lock taken and released during the source read rejects before any write and a rerun syncs (both directions, Jira sub-tasks, `resyncLink`); a `LAST_WINS` interleaving that would revert a Jira status, with its control; the `jiraid` lock of an issue moved during its creation, also across two connections to the same Jira site; historical migration retrying `RecordBusyError` twice, 5 s apart, then failing the item |
| `missingRemote.test.ts` | Queue worker marking of a pair after a 404 (one alert, one log entry), the sweep skipping marked pairs, the mark cleared only when the readability check passes, and the job watchdog covering that check |
| `missingRemoteProbe.test.ts` | Real engine, worker and polling with fake clients: a completed job keeps the mark while a record is missing, one alert across sweeps, restore through discovery, manual sync and resync, trashed or mismatched tickets, probe failures, the pair's own rule, a save of a link copy read before the mark or the clear keeps the stored state and a 404 of another slot during the probe keeps the mark (JFSHD-124), `SyncEngine.linkRecordsReadable` |
| `recoveryFollowupFilters.test.ts` | Real engine and worker with fake clients: the follow-up of a recovered creation completes although the source left its trigger filter or JQL filter (both directions, logged once), no echo writes afterwards, a newer Jira edit kept under `LAST_WINS`, filters still applied to ordinary pairs, to the opposite direction ("awaiting" throw), to a pair in review without an explicit resume and to an explicit resume from Jira (trigger filter and JQL), an explicit resume from Freshworks on a filtered ticket, and a public comment added while out of scope delivered once by the completing run (both directions) |
| `linkedSweep.test.ts` | Closed-pair classification (both sides closed, unfinished work stays active), Jira status category recording in both handlers, sweep groups with their own switch, interval and timestamp, `resyncChecks` |
| `oneWayMappingClaims.test.ts` | Which mapping owns a default-synced field (Project Pitfalls §31): a one-way mirror into another field leaves the default sync of the other direction on (status, priority, assignee, summary, description, both directions, create and linked updates), a same-pair one-way mapping and a disabled same-direction mapping still claim it; one-way mirrors refreshed once after a write the other way (JFSHD-144) with no echo, also under `LAST_WINS` retries and in-flight edits; refreshed under `LAST_WINS` and left as they are under `JIRA_WINS`/`FRESH_WINS`, settling under every policy; no ping-pong of one-way pairs and cycles (also through the `title` alias), no write-back into a default-synced field, and which baselines a write leaves behind; property paths of the Jira status, priority and assignee (`status.name`) claiming and writing as those fields; an empty status source skipping only the transition; the first of two mappings into one Jira field giving both the change and the value |
| `jiraTransitionFields.test.ts` | Jira transition fields and paths (JFSHD-107): value shaping by the screen schema (allowed values to `{ id }`, users, numbers, labels, textarea ADF, JSON as is, `{{freshId}}`), fields off the screen, already filled or not allowed left out; without configuration only `transitionIssueToStatus` runs; the transition whose screen has the configured fields, avoiding one with an empty required field; paths (intermediate status, furthest reachable, no transition-name match, at most `via.length + 1` steps, the error text, the issue re-read only when needed); errors after a step keep their identity and carry the hops; a 400 or 429 on the second step records the reached status, writes nothing to Freshworks and is finished by the next run (`pendingJiraTransition`, also under `LAST_WINS` and for a moved ticket); creation paths; a transition-written mapped field copied to Freshworks once, then no echo; a status mirror held during an unfinished chain and refreshed once the chain finishes (JFSHD-144); the update log; custom closed statuses in `isClosedLink` |
| `jiraFieldShaping.test.ts` | `shapeJiraFieldValue` / `shapeJiraFields` (JFSHD-106) for each Jira schema type (single, multi and cascading select, user, version, component, number, date, date-time, labels, paragraph, text, unknown), skip reasons, empty values, `resolveFreshValueToJiraAccount` (user mappings, account ids, no fallback) and the tolerance of `jiraFieldMatches` |
| `typedJiraFieldSync.test.ts` | Typed field values through the real handlers with fake clients (JFSHD-106, Project Pitfalls §9): Freshworks → Jira creations shaped by the create screen and updates by the edit screen, a field that cannot be written left out with one `SKIPPED` entry while the other fields are written, metadata that cannot be read (values sent as mapped, diagnostic logged), a 429 on the metadata read, Jira users mapped to Freshworks agents (unmatched ones left out, logged once per Jira change), Jira paragraphs into Freshworks custom fields as plain text, and no Jira → Freshworks write for values Jira only rewrote |
| `textTemplate.test.ts` | The shared template helpers (JFSHD-110, Project Pitfalls §36): `renderTemplate` in one pass (values never re-expanded, unknown or valueless placeholders verbatim, `$&` literal), `templatePlaceholders`, `stripRenderedTemplate` anchored at both ends with this record's id only, once, tolerating trimmed outer whitespace; the create-time title helpers, the 255-character Jira summary cap that shortens the subject and keeps the affix, and the strip helpers passing non-strings and untemplated rules through |
| `titleTemplates.test.ts` | Create-only title templates through the real handlers with fake clients (JFSHD-110): creates render the template in both directions and the snapshot holds the stored title; A → B, B → A, A → B rounds write no title under every conflict policy from either side; an edit of the prefixed title syncs back without the affix and converges; a later source edit writes the plain title; another record's prefix is copied unchanged; a 300-character subject capped at 255 with the affix kept; a rule without templates unchanged |
| `labelTagMerge.test.ts` | `isLabelTagMapping`, the filter (whole item, case-insensitive, `*`, `ALLOW`/`DENY`), `mergeLabelTags` without a base (union) and with one (additions and removals, target-only items and order kept), excluded items never added or removed, the same value mapping for source and base after the filter, `sameLabelTagSet`, and `@labelTagFilter` in `mappingSignatures` only for a rule with a filter |
| `labelTagSync.test.ts` | The labels ⟷ tags merge through the real handlers with fake clients (JFSHD-110): target-only tags and labels survive source changes (one-way rule, one-way mapping, bidirectional), a removed label removes only its tag; `DENY` routing items stay off the other side and are never removed, `ALLOW` syncs only matching items; a changed order writes nothing; no echo over A → B, B → A, A → B under every conflict policy; changing or removing the filter writes each pair once as a union, then stays quiet; a rule without a filter copies on create and merges updates |
| `dashboardLinkStatus.test.ts` | Synced issues and Queue pages: navigation (card, sidebar, mobile tab, saved tab, enter/leave, the Queue health link, the rule list reloaded on entering Sync rules, the active page of the mobile bar and its More menu: one bound text colour and the inset line of each layout), push and resume button rules per rule direction, conflict policy, project and pending state, manual sync request bodies, job polling and push outcomes (job first, log run second; a read of the pair alone when the reloaded page does not hold it); **Resync this pair** (JFSHD-146): `linkResyncOffered` per rule and link state (the route's refusals without a direction), confirmation texts per rule direction and policy, the request without a body, a returned waiting job, refusals, and the busy state shared with the pushes; a health problem of area `alerts` opens the Notifications tab (JFSHD-142) |
| `dashboardLinkInspector.test.ts` | The link inspector of the Synced issues page (JFSHD-122) in a VM: one `GET /api/links/:id/details` per expand with the encoded id, a late answer dropped after collapsing, expanding another pair or leaving the page, the 404, error and 401 texts (no rejection escapes without a client), the reload after a push, link or refused unlink of the expanded pair on that tab only, a successful unlink or retire collapsing the row first so no details are asked for the removed pair, `openLinksForPair` expanding the pair once the rows list it (from another tab and on the same tab, the attention filter off, a pair not listed not expanded, a failed load using the request up), the field labels (Freshworks status and priority names, Jira status categories, mapped assignees, missing values), the Preview record (a moved key previews the ticket, hidden without the rule or when only Jira can be previewed), Open in Activity logs filters, and the markup inside the one expanded cell with no payloads |
| `dashboardErrorHints.test.ts` | Actionable error hints (JFSHD-122): the bundled matcher (`src/web/errorHints.ts`) for each code (Jira field not on the screen and the editmeta skip, Freshworks 400/422 resolve rejections, 401/403, 429), texts that give no hint, fixed wording that never repeats provider text, the bypass mentioned only for a Freshservice rule with it off, the Jira advice by cloud ID and the provider named only when the side is known; a contract that feeds `classifySyncError` output (raw and after `redactError`) for axios-like errors into the matcher (also Freshworks bodies past the 1000-character cut, whose trailing `Validation failed` is lost: one long list of allowed values, many missing fields, a long wrong value listed before a missing field or business rule; and the first 50 characters, the alert dedup key, still naming the field) and pins the editmeta message template of `freshToJira.ts`; `errorHintFor` reading the loaded rule and connections; `openErrorHint` opening the wizard and then its stage (only the editor's own GETs sent), the connection dialog with the scoped-token option focused, the Sync rules or Connections tab when the rule or connection is not loaded, and nothing while a dialog is open; the hint template on every surface (Inbox polling and jobs, Link Inspector, Queue, both Audit log views) with its rule binding, and the focused elements |
| `apiManualLink.test.ts` | `POST /api/integrations/:id/links` (JFSHD-108): every 400/404/409/502 refusal writes no rows; already linked under another key (Jira issue id), busy record lock, `PROCESSING` job, open intent and `syncintent` marker, a resolved intent of another source naming one of the records; sub-task `409` and the `allowSubtaskMirroring` confirmation, counting only the children the rule direction and sub-task direction mirror (none listed when neither side is mirrored), a damaged mirror marker counted as no marker; children that already mirror each other (a re-link) are paired as `synced_tasks` rows and not counted; `NONE` stores snapshots, mapping signatures, seeded ledger rows and a `LINK` entry; a direction queues `RESYNC_LINK` with `direction`; an existing Jira-side link is never re-bound; a record linked (Jira or Freshworks side) or with an open intent through another connection to the same site is refused, a resolved intent from such a connection (Jira or Freshworks sourced) or of the rule's own connection is re-homed and deleted, also while its marker is still in the created record's description (markers of open intents and of other pairs' resolved creations still refuse), a pair created through a sibling connection is re-homed from the created record's side too, with or without its marker, while that created record with another counterpart is refused, `insertManualSyncLink` re-checks same-site links and open intents in its transaction and refuses a record that a same-site resolved creation of another source produced; a record held through a connection whose configuration cannot be read is refused also by a resolved intent there (Jira and Freshworks side, also when a readable sibling's resolved intent is the holder met first or the pair's own creation went into such a connection), which is kept, and `insertManualSyncLink` refuses such an intent in its transaction and removes intents only on readable same-site connections (JFSHD-139) |
| `manualLinkEngine.test.ts` | Real engine with fake providers (`createSyncScenario`): after a `NONE` link with differing fields, comments and attachments, two poll rounds in both directions and a sweep write and upload nothing under `LAST_WINS`, `JIRA_WINS` and `FRESH_WINS`; a comment added afterwards is synced once; edits of seeded items write nothing; a directed link pushes once without an echo (also with a provider that rewrites the description); a mapped artifact field does not echo; re-link overwrites stale ID fields; a crash after the commit leaves a no-op link |
| `apiUnlinkLive.test.ts` | `POST /api/integrations/:id/links/:linkId/unlink`: removes `PENDING` and `FAILED` jobs, side-effect intents, resolved intents and cascaded rows and writes `UNLINK`, leaving nothing for `retryFailedJobs` or `purgeExpired`; `409` for `PROCESSING`, mismatched identifiers and a busy lock; with suppression, polling over a fresh update, migration and a moved Jira key create nothing; without it a new record is created and the old pair is not restored; a manual link lifts the suppression; `DELETE` link also removes side-effect intents; unlink removes a resolved intent under a moved issue's old key; a connection change of the rule deletes that provider's ignored records |
| `dashboardManualLink.test.ts` | Synced issues page in a VM: "Link existing pair" form body, only the directions the rule allows, sub-task confirmation resend, unlink confirm texts, a cancelled confirm sends nothing, bindings of the new methods; `retireLink` (confirm text, encoded `DELETE`, refusals as the failed outcome, busy guard, leaving the page) |
| `inbox.test.ts` | The Inbox service (JFSHD-118): every group and its threshold (encryption key, backups, stale queue, rules without a connection, monitored polling only, pairs in review or missing at any age, reservations and unresolved intents only after the 15-minute job watchdog), the flagged-link pre-filter as a superset of `linkState`, each FAILED job counted once under its pair or intent or on its own, `retryable` and the notes, caps and order with exact counts, summary equal to details, an unavailable group, the dedup key helpers matching the keys the queue writes, an Inbox item for every health problem (a corrupt rule row's `rules` problem included); a rule with invalid configuration as one rules item with `invalid: true`, its failed job named and noted `The rule of this job has invalid configuration; restore or delete the rule first`, its pairs and creation intents named (intents with `ruleEnabled: false`), and a disabled one still one `rules` health problem and one rules item while paused for maintenance (JFSHD-140) |
| `inboxApi.test.ts` | `GET /api/inbox` (401, 400 for any query, 503, `no-store`), the `inbox` counts of `GET /api/health/details` equal to it without changing `status` or `problems`, both read-only (byte snapshot of the tables) and free of metadata, payloads, snapshots, remote results and unredacted errors; encrypted credentials without the key answer 200 with null URLs (also `GET /api/links`); `state` on `GET /api/integrations/:id/links`; a corrupt rule row answers 200 on both routes with the invalid rules item and equal counts, without quoting the stored text (JFSHD-140) |
| `linkDetailsApi.test.ts` | `GET /api/links/:id/details` (JFSHD-122) without a sync engine: 401, 400 for any query or a blank id, 404, `no-store`; read-only (byte snapshot of the tables) with exact key sets of the link row, both side states and the run summaries; no summary, description, custom fields, checksums, mapping signatures, markers, the expected hash, payloads or entries; creation and pairing markers in run messages and errors masked; at most five runs newest first with `moreRuns`, a sub-task run listed, another rule's runs of the same ticket left out, runs kept after the Jira key moved; absent snapshots null, corrupt snapshot values null; encrypted credentials without the key and a corrupt rule row answer 200 with nulls and no stored text |
| `dashboardInbox.test.ts` | The Inbox tab in a VM: the badge from the health report, loads only while shown (enter, leave, saved tab, every fourth tick), kept result on a failed reload, ignored 401 and superseded answers, rule, connection and tab jumps with fallbacks, resolve request bodies, input checks, refusals and toasts, Reject and allow retry (JFSHD-116: one danger question naming the marker, source, rule and whether a sync is queued, nothing sent when declined, busy or after leaving the Inbox, no overlap with Resolve, a found record named under the row and prefilled as the resolve target, an incomplete search confirmed a second time before `markerSearchedManually` is sent, refusals and network errors under the row, the success toasts and reloads), job actions, pushes judged by a read of the pair, unlink and retire reloading the Inbox; markup position, badges, text-only bindings, Retire only for missing records, Reject next to Resolve with one alert per row; the `ALERTS_UNREADABLE` Service item with Open notifications, the Notifications tab reloading its destinations on entry, and Edit connection opening the replacement dialog of a connection that cannot be read (JFSHD-142) |
| `dashboardLogGrouping.test.ts` | Audit log "By ticket" view: grouping by pair, single-key and sub-task runs, collapsed repeats, filter and search before grouping, merging of loaded pages |
| `dashboardConfirm.test.ts` | The confirmation dialog: `askConfirm`/`answerConfirm` (yes, no, a second question answers the first no, no dialog element answers no, Esc and backdrop, one open question per dashboard object), the top-level `<dialog>` markup and its buttons, no `confirm(` left in `src/web`, the pages or the bundle, and the impact details of each confirmation |
| `dashboardOverview.test.ts` | Overview uses Inbox counts, prioritizes problems, limits the summary to six rules and evaluates polling in both directions while accounting for intentional pauses. |
| `dashboardHealth.test.ts` | The sidebar health widget: the rate-limit metric, the maintenance pause getters and status label, and the maintenance banner markup |
| `dashboardPollNow.test.ts` | Rule rows: last and next poll labels from the health report (never, due, relative times, rate-limit holds, paused, dash, failed directions), why Poll now is disabled, `pollIntegrationNow` (notice, running and already-requested texts, server refusal, one health read 5 s later, busy guard), the stored `summary`, the Synced issues rule filter (`openLinksForRule`, kept by `openLinksPage`, chip, cleared on leaving), the delete confirmation counted from a reload (an older summary replaced, a failed reload uncounted) and the markup; rule rows that cannot be read (JFSHD-140): `invalid` stored (`[]` when absent), their Delete asking with `Rule: <name> (configuration cannot be read)` and the counted lines before it sends `DELETE /api/integrations/:id`, their markup (Delete only, no `x-html`) and the empty state that counts them |
| `dashboardStatusMatrix.test.ts` | The Status matrix (JFSHD-107) in a VM: Freshworks status options (the four defaults until the connection's statuses load, a saved unknown code kept), the closed-status checkboxes and the add input (6 or more, once, at most 50), transition field and path rows with the API caps, empty lists for a new rule and normalised lists on edit, a save rejected for a Status or Priority matrix list opening that stage; markup: the three direction buttons on status and priority rows (unset reads as both), the + Custom code input, "Set Default" disabled and the warning on a Freshworks → Jira only row, the limits of the new blocks, the closed sweep text |
| `rulePreview.test.ts` | `previewRule` with throwing write fakes and unchanged row counts: create and linked diffs in both directions, conflict-policy notes, trigger filters (also grouped), the JQL filter, out-of-scope records, a disabled rule, records linked under another rule or through a same-site connection, records unlinked with re-creation suppressed; title templates (rendered on CREATE, stripped of this pair's affix on UPDATE), the merged labels ⟷ tags row and the `comment header` row (JFSHD-110) |
| `apiRulePreview.test.ts` | `POST /api/integrations/:id/preview` and `POST /api/integrations/preview-draft` (JFSHD-120): body validation (`rule.` field details), connections missing or of the wrong type, direction and project 400s, provider 404 and sanitized 500, 409 without the stored text for a connection that cannot be read; a new draft (CREATE, `integrationId` null, also while paused) and an edited saved rule (its link gives UPDATE, the stored rule unchanged), both with unchanged table contents and throwing clients; `POST /api/jira/jql/test` (scoping, trailing `ORDER BY` removal, the search arguments, Jira 400 as `valid: false`, 401 as 500, 400/409) and `GET /api/jira/createmeta` (`required` and `hasDefaultValue`, issue type matched case-insensitively, no `allowedValues`, unknown issue type 400, 409); 409 on `/api/fresh/metadata` and 400 for an unreadable connection of the other type, no provider call on a 409 |
| `dashboardWizardAdvanced.test.ts` | The rule settings the editor used to hide (JFSHD-117) in a VM: an unchanged save sends every shown and hidden setting (including `issueLinking.jiraCustomFieldForFreshLink`, which the editor does not offer), a legacy rule opens with the engine's defaults and no change, the `userSync` save body (blank pairs dropped, half pairs kept, agent ids as numbers, blank fallbacks left out), the guard on user pairs, assignable users and agents loaded, normalised and dropped on a connection change, names and e-mails filled in or dropped by the user and agent pickers, option value suggestions from the create screen and the Freshworks choices with the list of options without a mapping, a rejected save opening Features, warnings counting pairs as saved; markup: every `IntegrationRule` key bound (with the listed exceptions), the datalists and their labelled inputs |
| `dashboardWizardDraft.test.ts` | The rule editor's draft aids (JFSHD-120) in a VM: Preview draft posts exactly `wizardPayload()` to `preview-draft` and leaves the editor clean, its pre-checks send nothing, a 400 opens the named stage; the saved-rule preview unchanged with a late answer dropped; Test JQL request and answers, the result hidden when its inputs change, stale answers dropped; the create screen loaded once per key; unit cases of `src/web/wizardWarnings.ts` (field types, required create fields incl. a sub-task's parent and an assignee mapping that replaces the user mappings, unused status and priority rows incl. several Jira statuses for one code, the creation default and a field mapping that owns the Freshworks status); a late draft-preview answer after the dialog closed is dropped; markup |
| `dashboardWizardGuard.test.ts` | The rule editor's unsaved-changes guard and Duplicate (JFSHD-121): clean closes after opening a new, edited or copied rule; what does not count as a change (metadata loads, field settings opened or saved unchanged, editor-only row flags, number/string flips, empty rows, spaces the save trims, the creation-default flag `false` written on rows that had none); the changed stages in the question; Keep editing, Discard changes and the follow-up of "Open connections"; a save closes without asking; nothing asked or closed while a save runs, and a late save leaves another opened form alone; the re-open after the browser closed a dirty editor; the copy (no id or timestamps, "(copy)", disabled, deep copy, saved as a new rule); the markup and its close expressions |
| `dashboardShape.test.ts` | The members of the dashboard object by kind (state, methods, getters, the accessor), live getters, the `activeSweepChoice` setter, no state shared between instances, `compose()` |
| `dashboardWriteSafety.test.ts` | Method, path and body of every request that changes something on the server, the confirmation in front of each, nothing sent when one is declined, `init()` and the poll only reading with one interval (plus the 10-second refresh when the restored tab is Queue) and each watcher once, re-entry guards; also the replacement of a connection that cannot be read (one `PUT` with the whole configuration and its secret; declining its 409 confirmation sends nothing more) and the discard of unreadable alert destinations (JFSHD-142) |
| `dashboardConnections.test.ts` | The connection dialog: server field errors under their inputs (summary fallback, cleared on reopen and save), the site-change confirmation of a 409 (declining sends nothing more; never asked on create), error slots wired to `aria-invalid`, the manual sync integration selector; connections that cannot be read (JFSHD-142): the card with the reason, no Test and **Replace configuration** (a readable card unchanged), a blank dialog that requires the secret, one `PUT` with the whole configuration, the 409 confirmation resent with `confirmSiteChange` (declining keeps the dialog open), the server's missing-secret message under the secret input, and pickers that name and disable such a connection and never preselect it |
| `dashboardApiClient.test.ts` | The per-dashboard API client: same-origin `/api/` only, session cookie, no redirects, one login redirect per client after a 401, logout, the poll stopping after a redirect |
| `dashboardAssets.test.ts` | Script order and blocking theme script on both pages, no inline script or handler, theme and login behaviour of the shipped `theme.js` and `login.js`, Tailwind keeping classes used only in code |
| `dashboardLineChart.test.ts` | The Activity charts: data check, axis scale, summary, stacked totals, geometry, date labels, keyboard navigation, tooltip side |
| `dashboardTimeZone.test.ts` | The Local/UTC date toggle (JFSHD-122), run with `TZ=Asia/Kolkata` so local and UTC differ in CI: local by default, only a stored `utc` selects UTC (other values, a throwing or missing `localStorage`), `setTimeZone` stores valid values only, `formatDate`/`queueDate` output in both modes, the toggle titles, `scheduleHint` (offset, next day, overnight windows, 24/7, invalid input, a zone west of UTC), the Poll now next-window suffix (none for an unreadable `nextAvailable`), hourly chart labels and redraw while daily charts stay UTC days, the markup routing dates through the helpers, the rule row hours only when both are set, and the toggles in the sidebar, rail and mobile header |
| `dashboardPalette.test.ts` | The command palette (JFSHD-122) in a VM: Ctrl+K and ⌘K open it once with `showModal` (the health popover hidden first) and close it again, other keys, key repeat, IME composition, Shift (`Ctrl+Shift+K`, also with a non-Latin layout) and Alt ignored, the default kept when it does not act, refused while the wizard, the connection, field settings, import, preview or migration details dialog or the confirmation is open, after a login redirect and while logging out; a late close event after reopening; entries in sections (pages, rules, a rule whose configuration cannot be read opening the Sync rules tab, connections, pairs, Manual sync for a Jira key or Freshworks ID) filtered by every search term; the pair search after a 300 ms pause from two characters, one encoded `GET /api/links?q=&limit=8` (query cut to 100 characters), a late answer dropped after closing, Esc or a newer query, failures as a short text and a 401 silent; arrows (wrapping), Home, End and Enter; every entry closing the palette before it calls the existing helper; the Manual sync prefill (`#42` to `42`, key in capitals, the rule chosen only when unambiguous, Run sync focused, no request, `triggerManualSync` never called; a prefill over the open dialog without a second `showModal`); the whole flow sending only GETs; no interval or watcher; the markup (one top-level dialog right before the confirmation, which stays last; the window key listener; combobox, listbox, groups and options; the Search buttons in the sidebar and the mobile header; the `x-ref` on Run sync; every dialog closing on a backdrop click, the Manual sync dialog kept open by the backdrop and Esc during its request) |
| `dashboardAutoRefresh.test.ts` | The Auto-refresh switch (JFSHD-122) in a VM: on by default, only a stored `0` turns it off (also with a throwing `localStorage`), `setAutoRefresh` stores `1`/`0`; switched off, the 4-second poll on every tab still sends `/api/stats` each tick and health every fourth but no page request, and the Queue page's 10-second tick sends nothing; switched on, each page reloads as before (the Inbox only with health); one `visibilitychange` listener that reloads the stats, health and the page shown at once (Inbox, Queue and the Bulk migration list included), nothing while hidden, logging out or with the switch off, no new timer, and init without `document.addEventListener`; Bulk migration polled only while a task is `QUEUED` or `RUNNING` in the list or the open details, loaded once on entering the tab and after start, cancel, delete and clear; the shared switch in the page header |

The dashboard suites load the shipped bundle (`public/assets/dashboard.js`) into a `node:vm` context through [`src/tests/helpers/dashboardHarness.ts`](../src/tests/helpers/dashboardHarness.ts) (`loadSyncApp`, `builtAsset`, `loadWebModule`), stub the network through `context.apiRequest` and answer confirmations by replacing `app.askConfirm`. They fail with `run "npm run build:web"` when the bundle is missing or older than `src/web`; `npm test` builds it first.
| `sync.test.ts` | Error propagation, disabled/directional rules, full source hydration, shared pair locks, privacy, assignee checksums, freshness policies, scoped filters |
| `queueMigration.test.ts` | Fatal/transient retries, shutdown drain, restart recovery, migration pagination/counting/cancellation, selected integration scope, attachment identity, task history |
| `scheduleAndSettings.test.ts` | Operating schedules: UTC windows and weekends unchanged, IANA time zones, working days, holidays, overnight windows, DST spring-forward and fall-back dates with a strictly later, allowed `nextAvailable`; schedule postponement without attempt consumption, persisted and imported schedule/resync settings |
| `schemaMigration.test.ts` | `user_version`, transactional schema setup with rollback, refusal of newer databases, upgrade of older files (including the `ignored_records` table created on an existing database), index set and query plans, and the v1 → v2 connection-scoped rebuild (rows kept with `''` connection IDs, `synced_comments`/`synced_tasks` not cascade-deleted, backfill when connections are assigned, full rollback with foreign keys restored on failure) |
| `connections.test.ts` | Connections CRUD with redaction and blank-secret updates, failed credential tests saving nothing, `409` on deleting a used connection, integration connection validation (type, enabling without connections, change after links), `connectionId` on the metadata routes and their shared, paced client per connection with `truncated` lists and a 429 pausing the site, encryption at rest and startup encryption of `connections.config`, identical Jira keys / ticket numbers on different connections syncing independently, connection-scoped creation intents and sub-tasks, per-connection client cache, polling skipping unassigned integrations; the same-site guard ([Project Pitfalls §18](project-pitfalls.md)): an issue (also under a moved key) or ticket linked through another connection to the same site gets one `SKIPPED` entry and no create, intent or alert, open and resolved sibling intents block while rejected ones do not, a record that a sibling's resolved creation produced and never linked is skipped instead of created (marker removed) or failed (marker kept), in both directions, concurrent creations through two same-site connections create one ticket (Jira) or one issue (Freshworks), the rule's own pending creation is still recovered while another rule's intent on the same connection does not exempt, no fan-out to another Freshworks account, a trigger-filtered record gets no same-site skip, `findSameSiteHolder` matches only other connections to the same site (also a sibling's created record, by key or issue id), and a same-type connection that cannot be read (damaged, or a configuration without a site) as the same site for its links, open and resolved intents and created records, with `siteUnknown` (JFSHD-139); connections that cannot be read (JFSHD-142): `GET /api/connections` (also `?type=`) lists them in their place with the fixed reason and no `config` (`listConnections`; `getConnections` still throws), a connection saved with a key and read without it listed so and repaired, its test 409 with no provider call; a replacement needs the secret and the connection's own type (400) and, with synchronized records, `confirmSiteChange` (409 `requiresConfirmation`), both before any provider call; it is tested with the submitted secret only, renamed, its bot ID filled in, stored in plaintext without a key, and stores the server-resolved cloud ID for a scoped token; a failed verification leaves the connection unreadable and unrenamed, and records gained, a deletion (404) or a concurrent repair (409) during verification keep the replacement out; a rule using such a connection saves disabled, an enabled save (also of a stored enabled rule) answers 409 `The rule cannot be saved enabled: …`, and a connection of the wrong type still gets the type error; the preview and creation-intent resolve cases are in `rulePreview.test.ts` and `creationIntentApi.test.ts` |
| `settingsEncryption.test.ts` | AES-256-GCM helpers (round trip, random IV, tampering, wrong key, truncated auth tags and IV lengths), secret settings encrypted with a key and plaintext without one, idempotent startup encryption that removes plaintext from the file, a wrong key failing startup while a missing key opens without reading credentials; after a lost key (JFSHD-142), a new key starts only once every connection that is read was replaced and the alert destinations were discarded (one still encrypted with the old key fails it), while the legacy, unread `jira_config` row keeps its old value and does not block it; key rotation with `previousEncryptionKey` (JFSHD-130): every stored secret (connections, alert destinations, legacy rows) re-encrypted once with the new key and counted in `rotatedSecrets`, later starts changing nothing and the old key alone refused afterwards; a mixed state (plaintext encrypted, values of the new key left, only values of the previous key counted); all or nothing: a value that is read and that neither key decrypts refuses the start with the fixed text naming both variables and leaves every row as it was; a legacy row under a lost key left as it is and one under the previous key re-encrypted; a previous key without a current key refused before the database is created; a blank previous key is no rotation, a padded one is trimmed and one equal to the current key rewrites nothing; no value of the old key left in the database file or its write-ahead log |
| `fieldMappingEdgeCases.test.ts` | Array and rich-text custom fields, Jira `key` mapping, strictly directional value mapping |
| `externalConfigImporter.test.ts` | Blank mapping values, ticket-id field detection, rejected configs without project key or issue type |
| `migrationEngine.test.ts` | Quoted default JQL, transient retry for items and page fetches, completeness check with scope filters, bounded diagnostics |
| `maintenancePause.test.ts` | The maintenance pause (JFSHD-121): `maintenance_paused` semantics (invalid rows read as not paused, `since` kept, `resumedAt`, persisted), `GET/POST /api/settings/maintenance` (400, 401), the manual link refused with 409 while paused with pairing artifacts (no provider call) and accepted without them (reads only, its initial sync waits), the worker claiming nothing while paused (no attempt, no outcome; a running job finishes), polling writing no state and stopping a running direction at its next page with the checkpoint kept, migration start 409 with dry run allowed, a running task waiting as `RUNNING` and cancellable, health and the Inbox without polling or waiting-queue problems while paused and with the post-resume grace, the metrics gauges (paused, last resume time) |
| `pollNow.test.ts` | Poll Now (JFSHD-121): a requested direction runs on the next pass even when not due and is used once, requests during a running cycle of the rule coalesce into exactly one follow-up (despite the `nextRunAt` the cycle writes), a request waits while rate limited, paused or outside the hours, a request taken by a cycle that a pause abandons is put back and runs after the resume, requests of deleted, disabled or redirected rules are dropped and `stop()` drops all; `running` versus `coalesced`; every status of `POST /api/integrations/:id/poll` (401, 503, 404, the five 409s with their fields, 202 `coalesced` and `running`), an end-to-end pass taken by the running scheduler, the `summary` of `GET /api/integrations` (equal to what a delete removes) and `GET /api/links?integrationId` with `q` and `attention` |

The table lists the main suites; `src/tests/` holds further focused regression files that `npm test` runs as well. Suites that need connections share the fixtures in `src/tests/helpers/connections.ts` (`addConnections`, `saveConnectedIntegration`, ...), which create a Jira and a Freshworks connection and an integration bound to them. Connections created with the default configs point at the same site, so a second pair needs distinct `baseUrl`/`domain` values unless the test is about same-site identity. `node --test scripts/*.test.mjs` runs the live runner helper tests for connections, comments, field mappings, and sandbox profiles. `npm test` includes this suite.

Run a focused suite after building:

```bash
npm run build
node --test dist/tests/sync.test.js
```

## 2. External Import Verification (`externalImportVerification.test.ts`)

Located at `src/tests/externalImportVerification.test.ts` (a node:test suite run by `npm test`), this verification suite validates the translation of external configuration JSON into native `IntegrationRule` definitions and verifies how `SyncEngine` behaves when executing rules with custom field mappings and lifecycle flags.

### 2.1. Rule Extraction Validation
* **Incident Rule**:
  * Asserts project key: `DEMO`
  * Asserts issue type: `[System] Incident`
  * Asserts ticket type: `Incident`
  * Asserts sync direction: `BIDIRECTIONAL`
  * Asserts sync flags: `syncComments = true`, `syncAttachments = true`, `syncOnlyPublicAttachments = true`
  * Asserts ID linking fields: `jiraCustomFieldForTicketId = 'customfield_10185'`, `freshCustomFieldForIssueKey = 'thirdparty_ticket_id'`
* **Service Request Rule**:
  * Asserts issue type: `[System] Service request`
  * Asserts ticket type: `Service Request`
  * Asserts linking fields match the Incident configuration

### 2.2. Status Transition Mappings & Creation Defaults
* **Rule 0 (Incident)**: Validates 4 status transitions:
  * Open (`2`)
  * Resolved (`4`)
  * Closed (`5`)
  * Pending Third-Party (`6`), marked with `isCreationDefault: true`
* **Rule 1 (Service Request)**: Validates 5 status transitions:
  * Open (`2`), marked with `isCreationDefault: true`
  * Resolved (`4`)
  * Closed (`5`)
  * Pending Third-Party (`6`)
  * Pending (`3`)
* **Creation Default Behavior**: Validates that statuses marked with `isCreationDefault` are applied only during initial entity creation and are not enforced during periodic updates.

### 2.3. Priority Mappings
Validates bidirectional mapping between Jira priority names and Freshworks numeric priorities:
* `Low` $\longleftrightarrow$ `1`
* `Medium` $\longleftrightarrow$ `2`
* `High` $\longleftrightarrow$ `3`
* `Highest` $\longleftrightarrow$ `4`

### 2.4. User Mappings with Fallbacks
* **Explicit User Mappings**: Verifies individual account translations (e.g. Jira account ID `'61dc00000000000000000001'` $\longleftrightarrow$ Freshworks user ID `10000000001`).
* **Fallback Account Handling**:
  * Jira fallback account: `'712020:00000000-0000-4000-8000-000000000099'`
  * Freshworks fallback agent/user ID: `10000000099`
  * Used automatically when an unmapped user creates or edits an issue/ticket.

### 2.5. Bidirectional Field Mappings & Category Value Transforms
* **Value Mapping Extraction**:
  * Group field (`customfield_10180` $\leftrightarrow$ `group_id`): 19 distinct value mappings.
  * Category field (`customfield_10191` $\leftrightarrow$ `category`): 4 value mappings.
* **Transform Robustness in `SyncEngine`**:
  * **Jira $\rightarrow$ Freshworks**:
    * Mapping by internal ID (`'10279'` $\rightarrow$ `'Application (ID: 52000095855)'`).
    * Mapping by label name (`'Application'` $\rightarrow$ `'Application (ID: 52000095855)'`).
  * **Freshworks $\rightarrow$ Jira**:
    * Full string matching (`'Application (ID: 52000095855)'` $\rightarrow$ `'10279'`).
    * Extracted label matching (`'Application'` $\rightarrow$ `'10279'`).
    * Extracted ID matching (`'52000095855'` $\rightarrow$ `'10279'`).

### 2.6. Lifecycle Flags Validation
* **`syncOnCreate` & `syncOnUpdate`**:
  * Tests a rule where Field A has `syncOnCreate: false, syncOnUpdate: true` and Field B has `syncOnCreate: true, syncOnUpdate: false`.
  * Verifies that on entity creation, only Field B is included.
  * Verifies that on entity updates, only Field A is included.
* **`defaultValueOnCreate` vs `emptyFallback`**:
  * When an incoming entity has an empty field on creation, `defaultValueOnCreate` is populated.
  * When an incoming entity has an empty field on update, `emptyFallback` is used, preserving existing data and preventing default values from overwriting changes.

---

## 3. Advanced Features Verification (`advancedFeaturesVerification.test.ts`)

Located at `src/tests/advancedFeaturesVerification.test.ts` (a node:test suite run by `npm test`), this verification suite covers advanced synchronization capabilities, including inline image processing, pairing tokens, ADF conversions, trigger filtering logic, and SQLite persistence.

### 3.1. `InlineImageService` Pairing Token Detection & Generation
Anti-loop protection prevents infinite webhook bounce loops between Jira and Freshworks when synchronization comments or issues are created:

* **Detection (`InlineImageService.isPairingComment`)**:
  * Detects engine signature: `[###jira-sync-hub:integration-xyz|link-abc]` $\rightarrow$ `true`
  * Detects legacy sync signature: `[###external-sync:sync-id]` $\rightarrow$ `true`
  * Ordinary human comments $\rightarrow$ `false`
* **Generation (`InlineImageService.createPairingComment`)**:
  * Formats target reference string and anti-loop token:
    ```
    Paired with #132442 - https://company.freshservice.com/helpdesk/tickets/132442

    [###jira-sync-hub:integration-xyz|link-abc]
    ```

### 3.2. Freshworks HTML Image Extraction and Jira Upload
When tickets contain inline screenshots, Freshworks stores them as `<img>` tags referencing short-lived or authenticated URLs. `InlineImageService` downloads the image binary and attaches it permanently to Jira:

1. **Tag Extraction**: Parses `<img>` tags, extracting `src` and optional `data-id`.
2. **Buffer Retrieval**: Calls `freshClient.downloadAttachment(src)` (with HTTP fallback).
3. **Upload to Jira**: Calls `jiraClient.addAttachment(key, filename, buffer)`.
4. **Syntax Replacement**:
   * HTML description: Replaces `<img>` with `<p><em>[Image: filename.png]</em></p>`.
   * Plain text: Replaces `<img>` with `[Image: filename.png]` (no wiki markup).

### 3.3. ADF (Atlassian Document Format) Rendering
Validates `adfToHtml` and `adfToText` converters for Jira Cloud ADF documents containing embedded media:

* **ADF Structure**:
  ```json
  {
    "type": "mediaSingle",
    "content": [
      {
        "type": "media",
        "attrs": { "id": "att-9988", "type": "file" }
      }
    ]
  }
  ```
* **HTML Output (`adfToHtml`)**:
  ```html
  <p><em>[Image: att-9988]</em></p>
  ```
* **Text Output (`adfToText`)**:
  ```text
  [Image: att-9988]
  ```

### 3.4. Trigger Filter Operators
Tests early evaluation of trigger filter rules to short-circuit processing before making unnecessary API calls:

| Operator | Rule Example | Match Behavior |
| :--- | :--- | :--- |
| `CONTAINS` | `labels CONTAINS "freshservice-integration"` | Passes if any array element or string contains the substring |
| `EQUALS` | `department EQUALS "Support IT"` | Passes if candidate strictly matches target value |
| `NOT_EQUALS` | `priority NOT_EQUALS "Low"` | Passes if none of the candidate values match target value |
| `STARTS_WITH` | `department STARTS_WITH "Support"` | Passes if any candidate string starts with prefix |
| `NOT_CONTAINS` | `labels NOT_CONTAINS "spam"` | Passes if no candidate contains the text; passes on an empty field |
| `IN` | `status IN "Open, Pending"` | Passes if any candidate equals any comma-separated item; fails on an empty field |
| `IS_EMPTY` / `IS_NOT_EMPTY` | `priority IS_EMPTY` | Value ignored; `''`, null, missing, `[]` and whitespace count as empty |

Groups (`ALL` / `ANY`, two levels deep), flat-filter parity, flattening and `describeTriggerFilters` output are covered by `src/tests/triggerFilterGroups.test.ts`; API rejection of deeper nesting and empty groups by `src/tests/api.test.ts`; the wizard's inline editing by `src/tests/dashboardTriggerFilters.test.ts`.

### 3.5. Status Mapping Cross-Referencing
In Freshworks, ticket statuses are numeric (e.g. `2` = Open, `6` = Pending Third-Party). When a trigger filter checks:
```json
{ "field": "status", "operator": "CONTAINS", "value": "Pending Third-Party" }
```
`SyncEngine.resolveDisplayValues` uses the integration rule's `statusMappings` to resolve numeric status `6` to its human-readable status name (`"Pending Third-Party"`), allowing string-based filter conditions to match numeric status fields correctly.

### 3.6. External Config `itemsFilters` Parsing
Verifies that `importExternalConfig` converts nested `itemsFilters` into typed `TriggerFilterCondition` arrays:
* Extracts Jira label filters: `{ field: 'labels', operator: 'CONTAINS', value: 'freshservice-integration' }`
* Maps `not contains`, `is empty`, `is not empty` and `in` to `NOT_CONTAINS`, `IS_EMPTY`, `IS_NOT_EMPTY` and `IN`.
* Extracts Freshworks filters: status condition and vendor custom field (`thirdparty_vendor CONTAINS "Acme Vendor"`).

### 3.7. SQLite Schema Persistence Round-Trip
Verifies that advanced configuration columns persist and retrieve accurately in the SQLite database:
* `trigger_filters` JSON text column persists `jiraFilters` and `freshFilters`.
* `pairing_comment_enabled` integer column correctly preserves boolean flag (`1` / `0`).
* Confirms `deepStrictEqual` between original configuration and database retrieved object.

---

## Resilience Verification (`resilienceVerification.test.ts`)

Checks error classification for rate limits, upstream outages, fatal HTTP errors, and network errors; extracts concise messages from HTML error pages and validates Jira edit-screen field filtering. It is a node:test suite at `src/tests/resilienceVerification.test.ts`. Run it directly with:

```bash
npx tsx --test src/tests/resilienceVerification.test.ts
```

## 4. Running Tests

### Running the Advanced Features Verification Suite
Executes all Phase 2 advanced feature assertions (InlineImageService, ADF rendering, trigger filters, and SQLite schema round-trip):

```bash
npx tsx --test src/tests/advancedFeaturesVerification.test.ts
# or, after a build:
node --test dist/tests/advancedFeaturesVerification.test.js
```

**Expected Output:** the node:test runner reports every test in the file as passing (`# fail 0`).

### Running the External Importer Verification Suite
Executes all external config parsing, status default mappings, priority mappings, user fallbacks, and sync engine lifecycle flag tests:

```bash
npx tsx --test src/tests/externalImportVerification.test.ts
# or, after a build:
node --test dist/tests/externalImportVerification.test.js
```

**Expected Output:** the node:test runner reports every test in the file as passing (`# fail 0`).

### Running Built Tests via `npm test`
To build CSS/TypeScript and run all regression and verification suites (all `src/tests/*.test.ts` files, compiled to `dist/tests/`):

```bash
npm test
```

To run only the three verification suites against an existing build:

```bash
node --test dist/tests/externalImportVerification.test.js dist/tests/advancedFeaturesVerification.test.js dist/tests/resilienceVerification.test.js
```

These checks use local mocks and fixtures. Live provider authentication, workflow permissions, polling behavior against real data, and deployment compatibility require separate validation against the intended instances.

### Interpreting Failures
If an assertion fails:
* An `AssertionError` is thrown indicating the expected vs actual value.
* The test is reported as failed and the test run exits with a non-zero code.
* The failing stack trace pinpoints the exact file and line number in the verification test:
  ```text
  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:
  + actual - expected
  + 'Open'
  - 'Pending Third-Party'
      at TestContext.<anonymous> (.../src/tests/externalImportVerification.test.ts:50:10)
  ```
