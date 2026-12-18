# Scheduled Synchronization

Automatic synchronization uses polling only. The service makes outbound Jira/Freshworks API calls; inbound webhook receivers are removed. Create a Jira and a Freshworks connection, assign them to an integration, and enable it. `MANAGEMENT_API_TOKEN` protects the dashboard API; a webhook token and public callback URL are unnecessary. Outbound Slack/Teams/Discord/generic alert webhooks remain available.

## Configuration and first activation

Each rule has `pollingIntervalSeconds` (default `120`, integer range `30`–`86400`). Choose it from the preset list under **General & Direction → Check for changes every** (30 seconds to 24 hours; a stored value outside the presets is shown as custom). Disabled integrations are not polled. An enabled integration without an assigned Jira and Freshworks connection (for example one that existed before connections were introduced) is skipped: each of its directions gets a `polling_state` row with `lastError` `No Jira/Freshworks connection assigned` (or `Jira or Freshworks connection is unavailable` when an assigned connection is missing or of the wrong type), rechecked every minute, and nothing is discovered or queued until it is fixed. A connection whose stored configuration cannot be read (encrypted while `SETTINGS_ENCRYPTION_KEY` is not set, or not valid) skips its rule the same way, with `lastError` `<Jira|Freshworks> connection "<name>" (<id>) cannot be read: ` followed by the next step (`SETTINGS_ENCRYPTION_KEY is required to read stored credentials; start the service with the key they were saved with, or replace its configuration on the Connections tab`, or `its stored configuration is not valid; replace its configuration on the Connections tab, or restore the database from a backup`). The stored text is never recorded (any other error while the rule's clients are built gives `Jira or Freshworks connection cannot be read`), and the pass continues with the next rule ([Project Pitfalls §25](project-pitfalls.md)). Each integration is polled with the clients of its own connections, so integrations on different Jira sites or Freshworks accounts are discovered independently. Discovery and queued automatic work honor the rule's operating schedule: time zone, working days, holidays and working hours ([Configuration §3.12](configuration.md#312-operating-schedule--reconciliation)). Outside it a direction is skipped without changing an existing state or checkpoint (a rule first enabled outside its schedule gets its first checkpoint at that moment, so its first cycle covers the time since then), so a direction that fell due meanwhile starts within about a second after the schedule opens. Manual sync and historical migration still bypass operating hours.

On first activation, each direction's durable checkpoint starts at the current time. Discovery overlaps that checkpoint by five minutes (Jira rounds the window outward to whole minutes). This picks up recent changes without automatically migrating all historical tickets. Use **Bulk Migration** to bring in older, unlinked records. Existing links are also checked on the first successful polling cycle.

Once initialized, a checkpoint survives restarts and pauses. The next scan reads from that checkpoint, including changes made during downtime. The interval is a delay after a completed discovery pass; serial API work, retries, and other integrations can increase actual latency.

## Changing a rule's connections

Queued jobs carry only the rule and the record key or id, and the worker resolves the rule's current connections, so work discovered on one connection must never run against another. When a save moves a rule away from a Jira or Freshworks connection it had (to another connection or to none; a rule with links cannot move, see [Configuration §3.0](configuration.md#30-connections-jiraconnectionid-freshconnectionid)), the same transaction:

- deletes the rule's `PENDING` and `FAILED` `POLL_SYNC` and `MANUAL_SYNC` jobs whose source record is on that side (`jiraKey` for the Jira side, `freshTicketId` for the Freshworks side). `RESYNC_LINK` jobs are kept: they name a link, and a rule with links cannot move. The save is refused while a job of the rule is `PROCESSING`;
- deletes the `polling_state` row of the direction that reads that side (`JIRA_TO_FRESH` for Jira, `FRESH_TO_JIRA` for Freshworks). The next scan seeds it like a first activation, at the current time minus the five-minute overlap: records changed on the new connection before that need **Bulk Migration**;
- deletes the rule's ignored records of that provider ([Sync Engine §17](sync-engine.md#ignored-records)).

A save that keeps the connections changes none of this. A first assignment (no connection stored before on that side) keeps the queued jobs and the checkpoint; it still clears that provider's ignored records. A switch to another connection of the same site is a move too, so it drops the side's queued jobs (including failed ones shown in the Inbox) and restarts its discovery at the current time: to rotate credentials, edit the connection in place (`PUT /api/connections/:id`) instead. A discovery request of the old connection still in flight when the save happens is dropped when it returns: after every page request the poller checks that the rule still reads that side from the connection it polled, and queues the page and completes the cycle synchronously right after that check, so a save cannot come between. The page is not queued, no checkpoint is written, and a late failure records no `lastError`, log entry, failure streak or alert. In a `BIDIRECTIONAL` rule this holds for the second direction of the pass too, which uses the clients read before the first; it is skipped before its checkpoint row is read, so the row the save deleted is not created again. Each rule is read again when the pass reaches it, so a rule disabled, moved or deleted during an earlier rule's request writes no polling state. A Poll Now request taken by such a cycle is put back. Moving a *connection* to another site (`PUT /api/connections/:id`) is not covered: disable the rules that use it and let their queued jobs drain first ([Project Pitfalls §8](project-pitfalls.md#8-truncated-scans-must-not-advance-the-checkpoint-past-what-was-seen)).

## Discovery and delivery

1. The scheduler checks enabled rules and allowed directions. Each `(integrationId, direction)` has independent progress in `polling_state`.
2. Jira discovery searches the configured project/type by `updated`, ordered by update time and key. Enabled subtask sync also discovers subtasks. It follows Cloud cursor pagination or the existing offset search fallback, and skips approximate-count requests.
3. Freshworks discovery calls `GET /api/v2/tickets?updated_since=<ISO timestamp>&page=...&per_page=30`, with `&workspace_id=<id>` when the rule of a Freshservice connection names a workspace. It accepts Freshservice's wrapped response and Freshdesk's array response. Errors are propagated; discovery never falls back to an unfiltered query. New tickets are routed by type, department, group, company, product and workspace; existing links stay eligible after routing fields change. Scoped trigger filters are applied later by the sync handler.
4. Every discovered page is committed to SQLite as `POLL_SYNC` jobs containing IDs and the explicit integration/direction. Waiting jobs are coalesced by that identity. A record currently processing can acquire a follow-up job so a new change is not swallowed; the queue worker does not claim that follow-up while the record's run is still going, so it does not contend with that run for the record's lock.
5. Only after all pages and any linked-record sweep are queued does the checkpoint advance to the start of the scan. A crash before that update replays the window; pending identities coalesce. A failed discovery retains its lower bound and exposes the error.
6. Queue processing fetches the current full source record and invokes the existing engine with `triggerSource: POLLING`. Enablement, direction, scoped filters, conflict policies, snapshots, privacy, comments, and attachments remain effective. Jobs have five attempts, classified retries, and schedule deferral without consuming an attempt. Up to `QUEUE_CONCURRENCY` jobs (default 3) run at once; a job whose record another run holds waits for it (5 s, doubling up to 60 s) without consuming an attempt. Jobs of an integration without usable Jira/Freshworks connections are likewise postponed by 60 s without consuming an attempt (no alert, no failed log entry) and run once connections are assigned. The same holds when a connection of the rule cannot be read: the job's `last_error` is the `… cannot be read: …` text above, and it runs once the connection can be read again.

Discovery success means records were durably queued, not that all destination writes succeeded. Failed delivery jobs remain visible in queue metrics and audit logs. The design does not guarantee exactly-once remote writes if a provider accepts a write but its response is lost.

## Linked-record checks

A successful polling pass also queues existing links for its direction (the linked-record sweep). This checks comments, attachments, and tasks even when incremental ticket discovery did not return a linked record. Links are swept in two groups, each with its own switch and interval in the integration's `linkedSweep` setting:

| Group | Which pairs | Default |
|---|---|---|
| Active | Every pair that is not closed | Enabled, every 15 minutes (`activeEnabled`, `activeIntervalMinutes`) |
| Closed | Freshworks ticket last seen Resolved (4), Closed (5) or in one of the rule's custom closed statuses (`freshClosedStatuses`) **and** Jira issue last seen in a status of the Done category | Enabled, every 24 hours (`closedEnabled`, `closedIntervalMinutes`) |

A group is queued when its interval (1–10080 minutes) has elapsed since its last sweep, or when it has never been swept. The actual cadence is rounded to polling cycles and can be longer when the polling interval is longer. `resyncChecks: true` sweeps the active group on every cycle whatever its interval; it does not affect the closed group. Each group records its own timestamp (`lastReconciledAt` for active, `lastClosedReconciledAt` for closed).

The group of a pair is decided from the link alone, without a remote call: the Freshworks status code comes from the link's Freshworks snapshot (never its label; custom codes count only when listed in `freshClosedStatuses`, see [Configuration §3.5.4](configuration.md#354-custom-closed-statuses-freshclosedstatuses)) and the Jira status category from its Jira snapshot (`statusCategory`, recorded whenever a handler reads the issue). Anything unknown counts as active. This includes links from before the category was recorded, until their first Jira → Freshworks job, and pairs of a `FRESH_TO_JIRA`-only rule whose Jira issue has not been read since it reached Done. A pair with unfinished work is always active, because that work is retried by the sweep: a pending creation step (`pendingCreationRecovery`, `creationRecoveryNeedsReview`, `pendingPostCreate`, `pendingJiraDescription`, `pendingMarkerCleanup`), a Jira transition path that stopped part way (`pendingJiraTransition`), a non-empty `pendingJiraFields`, or a reserved comment/attachment/task delivery in `side_effect_intents`. The exception is a pair marked `creationRecoveryNeedsReview`: it stays in the active group, but its field sync is skipped until an operator resumes it ("Resume from Freshworks" on the dashboard's Synced issues page, or `POST /api/sync/manual` with `resumeCreationRecovery`).

Between closed-group sweeps, or with that group disabled, a closed pair is processed only when incremental discovery returns it (a reopen, a new comment or a field edit that moves the record's update date). A failed job of a closed pair is retried automatically only by the next closed-group sweep; requeue it from the queue view when that is too late.

Sweep jobs are queued in the `SWEEP` tier, the last of the four queue tiers (`MANUAL` 10, `DISCOVERY` 20, `RESYNC` 30, `SWEEP` 40): they are claimed only when no manual, discovery or resync job is due, and with `QUEUE_CONCURRENCY` of 2 or more, sweep and resync jobs together hold at most N−1 slots, so they never occupy every slot and a change found by discovery is not stuck behind them. Within a tier the rules take turns (the rule with the fewest running jobs, then the one claimed least recently), so one rule's large sweep does not hold back another rule's sweep. A change discovered for the same record raises its waiting sweep job to the `DISCOVERY` tier; an enqueue never lowers a tier. A bulk resync of any rule holds back every rule's sweep until it drains. It uses normal polling policies, not the manual override.

A pair whose job failed with HTTP 404 (a deleted issue or ticket) is marked in the link metadata (`missingRemote`), alerted once, and left out of later sweeps. Discovery and manual sync still process it; a completed job of the pair (discovery, manual push, resync) clears the mark only when both the issue and the ticket can then be read (a ticket reported as deleted counts as missing). A temporary 404 therefore does not heal by itself: the pair stays "Record missing" until one of its records changes, an operator pushes it, or the rule is resynced (`POST /api/integrations/:id/resync` includes marked pairs). The dashboard's Synced issues page lists such pairs as "Record missing" (state `MISSING_REMOTE` in `GET /api/links`), together with pairs that have unfinished work, under its "Needs attention" filter. That filter is not the Inbox: the Inbox lists pairs in review or with a missing record, and pairs whose reserved delivery is older than 15 minutes, next to failed jobs and polling errors of all integrations, but not unfinished work recorded only in the link metadata, which stays in this filter.

The explicit **Resync** button / `POST /api/integrations/:id/resync` remains an administrator action using the existing manual reconciliation behavior. It queues one `RESYNC_LINK` job per linked pair in the `RESYNC` tier, ahead of sweep jobs and behind manual and discovery work (processed with the queue's retries and per-site 429 pause) and does not discover new unlinked records.

## Poll now

The **Poll now** button of a rule row / `POST /api/integrations/:id/poll` runs a normal discovery cycle for the rule's directions without waiting for `pollingIntervalSeconds`. The route only records a request in `PollingService` (in memory, keyed by integration and direction) and answers 202; the scheduler, which looks every second, treats a requested direction as due whatever its `nextRunAt`. An idle server therefore starts within about a second; a pass that is already running takes the request when it reaches the rule, and a pass busy with other rules finishes them first.

- **Gates stay.** The route answers 409 while paused for maintenance, for a disabled rule, without usable connections, with a connection that cannot be read (the `… cannot be read: …` text as `error`), outside the operating schedule (with `reason` and `nextAvailable`, the next window written in the rule's zone) and when the site of every polled direction is rate limited (with `pausedUntil`), and 503 when polling is not running (startup or shutdown). A request accepted before a gate closes waits: it is consumed only when its direction is actually polled, after the schedule, rate-limit and pause checks and before the first provider call, and it is put back when that cycle stops without completing or failing (a pause that starts, or a rule disabled, redirected or moved to another connection, during it), so it runs after the resume. The rate-limit gate is the in-memory pause of the site: after a restart Poll Now can call a site that is still inside a 429 window from before the restart ([Project Pitfalls §24](project-pitfalls.md)).
- **Coalescing.** A request made while a cycle of the rule runs answers `running: true` (and `coalesced: true`) and makes exactly one more cycle follow it, even though the running cycle writes a new `nextRunAt` when it completes; repeated requests add nothing. A second request before the first was taken (held by a rate limit or the hours, or the pass is busy with other rules) answers `coalesced: true` with `running: false`: the pending request still runs once. The dashboard says "is running; another one follows right after it" only in the first case and "is already requested" in the second.
- **Lifetime.** Requests of a deleted or disabled rule, or of a direction the rule no longer polls, are dropped at the next pass; shutdown drops all. A restart loses them, which is harmless because the first pass after a start polls every due direction.
- **Same cycle.** The forced cycle keeps the checkpoint rules (its cursor is the start of the pass, so the overlap only grows), queues `POLL_SYNC` jobs in the `DISCOVERY` tier like any discovery, and runs a linked-record sweep only when one is due. Its queued jobs still honor the operating hours.

The rule row shows the outcome without a timer of its own: **Last poll** (latest completed cycle of the directions the rule polls), **Next poll** (`due`, `in 2m`, held until a rate limit of the direction's site ends, `paused` under maintenance, `—` for a disabled or unconnected rule) and an amber "last poll failed" marker with the error as its tooltip, all read from `GET /api/health/details` (`polling` and `rateLimits`), which the dashboard refreshes every 16 seconds and once more five seconds after a Poll now. **Next poll** does not evaluate the operating hours; the row shows them next to the rule settings.

## Status and failures

**Settings → Scheduled Sync** displays last completed discovery and the last discovery error for each direction. Authenticated API clients can read:

```http
GET /api/polling/status
Authorization: Bearer <MANAGEMENT_API_TOKEN>
```

```json
{
  "states": [{
    "integrationId": "rule-id",
    "direction": "JIRA_TO_FRESH",
    "cursor": "2026-11-09T12:00:00.000Z",
    "lastCompletedAt": "2026-11-09T12:00:05.000Z",
    "lastReconciledAt": "2026-11-09T12:00:05.000Z",
    "lastClosedReconciledAt": "2026-11-09T06:00:05.000Z",
    "nextRunAt": "2026-11-09T12:02:05.000Z"
  }]
}
```

Optional `lastError` describes the previous discovery failure. Discovery honors classified API cooldowns, including `Retry-After`. An HTTP 429 also pauses the site of the connection that direction calls (shared with the queue worker and migration); while it lasts, every direction that calls that site, in any integration, is skipped without touching its state or checkpoint, and other directions and integrations carry on. Fatal discovery errors wait five minutes before checking again, and unclassified failures wait thirty seconds. Discovery errors are recorded as `POLLING / RECONCILE / FAILED` audit entries. Entity delivery has the separate queue retry/alert policy.

SIGINT/SIGTERM stops every queue slot from claiming, drains discovery, then waits for all running queue jobs and migration work before closing SQLite. Run one server process per database.

## Maintenance pause

`POST /api/settings/maintenance` with `{ "paused": true }` (Settings → Maintenance pause) stops discovery without touching any rule: no pass starts, and a direction that is reading pages stops when its current page request returns, without queueing that page or completing its cycle. Its checkpoint, `nextRunAt`, `lastError` and sweep timestamps stay as they were, and nothing writes `polling_state` while paused (rules without connections included). Already queued `POLL_SYNC` jobs wait, because the queue worker claims nothing either. After the resume the next pass reads from the retained checkpoint (minus the five-minute overlap), so changes made during the pause are discovered, and linked-record sweeps that fell due run in that pass. Health does not mark polling stale while paused and, after the resume, counts staleness from the resume time. The pause is stored in the database and survives restarts. See [Deployment](deployment.md#maintenance-windows) and [Project Pitfalls §23](project-pitfalls.md).

## Limits

- Jira still uses the existing REST v3 client; a general Data Center REST v2 adapter is not implemented.
- Polling's Freshservice listing covers one workspace per rule: the rule's `freshWorkspaceId`, or the account's primary workspace when it has none (the editor says so on an account with several workspaces). It never sends `workspace_id=0`. A ticket that moves to another workspace after it was linked is no longer listed by discovery and is found only by the linked-record sweeps; changing a rule's workspace backfills nothing, so older tickets of the new workspace need Bulk Migration ([Project Pitfalls §45](project-pitfalls.md)).
- Freshdesk limits ticket listing to 300 pages. Listing is sorted by `updated_at` ascending, so when the cap is hit and the last ticket seen is later than this window's lower bound (plus the 5-minute overlap), the checkpoint advances to that ticket's `updated_at`, the next cycle runs immediately, and the linked-record sweep is skipped until discovery has caught up. With no such progress (or on Freshservice) discovery stops with an error and retains the checkpoint. The general safety limit is 10,000 pages. Large catch-up windows may require operational intervention; truncation is never treated as success.
- The five-minute overlap mitigates indexing lag and boundary races, but is not a guarantee against arbitrarily delayed discovery of previously unlinked records. Linked-record sweeps cover existing pairs.
- Freshworks tickets are qualified by scoped `triggerFilters.freshFilters`. Migration request queries have their separate behavior.
- Comment edit propagation is supported (via `synced_comments.content_hash`, except when visibility is tightened to internal on a public or unknown-visibility copy), while deletion propagation and comment visibility changes on edit remain unsupported.

Provider references: [Freshservice ticket listing](https://api.freshservice.com/v2/#list_all_tickets), [Freshdesk API](https://developers.freshdesk.com/api/), and [Jira JQL date fields](https://support.atlassian.com/jira-software-cloud/docs/jql-fields/#Updated).


## Discovery isolation and stalled jobs

Jira discovery uses stable key ordering. When opaque continuation tokens are unavailable,
it queries the next key range with offset zero, avoiding mutable offset-page boundaries.
A page shorter than requested ends the scan only when Jira reports it as the last one: a
server that returns fewer issues per page than asked is read on by key, and an empty page
that is not the last fails the direction with its checkpoint retained.
Each direction has a two-minute budget checked between requests and before committing its
checkpoint. Budget exhaustion preserves the lower bound and lets the next direction run;
an in-flight request must settle before control moves on. Oversized catch-up windows may
need Bulk Migration. Freshworks retains offset pagination and the five-minute overlap;
this does not provide a provider-side snapshot under concurrent edits.

Malformed integration JSON is skipped with a configuration diagnostic rather than silently
replaced with empty mappings; health (area `rules`), the Inbox rules group and `invalid` of
`GET /api/integrations` list such rows. Building a rule's clients is isolated per rule: a
connection that cannot be read skips only the rules that use it. Cursor failures are
isolated to their direction. Repeated
identical discovery errors are logged on change; three consecutive failures trigger the
configured alert service. The in-memory failure streak resets after success or process restart, and counts only failures of the connection the direction polls now: a rule moved to another connection starts a new streak.

A queue handler exceeding fifteen minutes triggers a fail-stop watchdog and process exit
with code 1. Each queue slot has its own watchdog; the first trip stops every slot from
claiming and exits, and the jobs running in other slots end with the process (their
claimed attempts count at the next start). Run the server under a restart supervisor (Docker Compose already supplies one).
The worker never starts a retry while the abandoned handler could still perform writes.
Startup recovers interrupted jobs only while their durable retry budget remains; exhausted
jobs become FAILED and can be requeued explicitly. The watchdog covers queue handlers,
not the separate historical migration engine.
