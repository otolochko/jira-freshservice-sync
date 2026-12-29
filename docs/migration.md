# Migration & Configuration Import Guide

This document provides a comprehensive guide to historical data migration and third-party configuration import in the **Jira ⟷ Freshworks (Freshservice/Freshdesk)** synchronization engine.

---

## 1. Historical Migration Engine (`migrationEngine.ts`)

The Historical Migration Engine is designed for bulk backfilling and historical synchronization of existing Jira issues and Freshworks tickets. It allows organizations to populate an initial dataset when onboarding the sync engine or migrating tickets across platforms using the same mapping and deduplication engine as scheduled polling.

### Architectural Overview

```
   Client / Admin
        |  POST /dry-run, /start, /pause, /resume, /retry-failed, /cancel
        v
   MigrationEngine
        |
        |  1. List every matching record          Jira / Freshworks listing
        |     (migrationListing.ts)       <------ (keys and ids only)
        v
   migration_items (SQLite): one row per record, with its outcome
        |
        |  2. Sync the PENDING rows one by one
        v
   SyncEngine: handleJiraEvent() / handleFreshEvent()  (reads each record itself)
```

### Connections

A migration runs for one integration and uses that integration's Jira and Freshworks connections (clients and bot identities), so the integration must have both assigned. Dry-run and start fail with `Jira or Freshworks connection is missing` otherwise. Created links are scoped to those connections, and the connections of an integration cannot be changed once it has links.

### Key Capabilities

1. **Dry-Run Preview**:
   - Queries the source system using the configured integration criteria or custom query string.
   - Computes total matching items without executing any synchronization actions.
   - Returns a slice of the first 10 matching records for user inspection.
   - Uses Jira Cloud `/rest/api/3/search/jql` with `/rest/api/3/search/approximate-count` when a count is absent. Cloud totals may be estimates; dry-run previews do not evaluate every sync-handler filter or predict exact creates/updates.

2. **Background Processing: List First, Then Sync**:
   - When a migration starts, the engine records a task in SQLite with status `RUNNING` and runs it in the background, detached from the HTTP request.
   - The run first **lists** every matching record into the table `migration_items` ([`migrationListing.ts`](../src/services/migration/migrationListing.ts)). Nothing is synced until the listing ends: a sync updates its records, which moves them between the pages of a listing that is still being read. A record listed twice stays on the list once.
     - **Jira to Freshworks**: cursor `nextPageToken` pagination on Jira Cloud (`/rest/api/3/search/jql`), offset pagination (`startAt`) on Jira Data Center/Server, 100 issues per page.
     - **Freshworks to Jira**: on Freshdesk, a migration without a query or with only `company_id:N` is listed by update time, oldest first: after a full page of 100 the next request asks `updated_since` one second before the last ticket read, so page numbers do not limit it. More tickets of one second than a page holds are read by page number up to the end of the group and back to page 1; so are the tickets updated in the last minutes. Tickets updated during that reading are asked for again, until one page holds all that is left. Everything else is listed by page number: the whole listing of a Freshservice workspace (100 per page), a department on Freshservice and custom queries (30 per page). A department or company scope is also checked on each returned ticket. A department and custom expressions use Freshservice `/api/v2/tickets/filter`, custom expressions on Freshdesk `/api/v2/search/tickets`. On Freshservice a rule with a workspace (`freshWorkspaceId`) lists that workspace only: the unfiltered listing adds `workspace_id=<id>` as a URL parameter, and a department or custom expression becomes `"(<query>) AND workspace_id:<id>"` (the filter endpoint refused the URL parameter on an account with one workspace, [Project Pitfalls §45](project-pitfalls.md); quotes around the query are removed first). The dry run uses the same queries. A rule without a workspace lists the primary workspace.
     - A listing that does not reach its end (a short or repeated page, a page limit, a provider error after the retries) fails the task before anything is synced.
   - The run then syncs the listed records one by one, in the order they were listed. The sync handler reads each record itself, as a queue job does, so it syncs the record as it is now. The migration's **query** is evaluated only by the listing: a record that stopped matching it since then (for example `status = Open` before a long pause) is synced too, unless the rule's own scope and filters reject it. The dashboard says so before it resumes or retries a migration with a typed query; start a new migration to use what the query matches now.
   - The listing pauses 500 ms between two pages.
   - Operating schedule constraints (`ScheduleDeferredError`) are bypassed for migration, treating it as an intentional admin batch action.

3. **Progress, Metrics Tracking & Audit Logging**:
   - The `migration_tasks` row tracks:
     - `total_items`: the dry run's estimate until the listing ends, then the exact number of records on the list.
     - `processed_items`: records that have an outcome.
     - `success_items`: records whose handler reports a successful sync (may include auxiliary work with unchanged fields).
     - `failed_items`: records that raised errors.
     - `status`: `RUNNING`, `PAUSING`, `PAUSED`, `CANCELLING`, `COMPLETED`, `FAILED` or `CANCELLED` (`QUEUED` is only the column default). `PAUSING` and `CANCELLING` are tasks that were asked to stop while a provider operation is still running.
     - `errors`: the last 50 errors (`<record>: <message>`).
   - An item's outcome and the task counters are written in one transaction.
   - If the item count cannot be obtained at start, the migration still runs: `totalItems` stays 0 until the listing ends, the first entry of `errors` is `Item count unavailable: <message>`, and the start log says the count is unavailable.
   - The `sync_logs` table (Activity logs tab) records the start, a resume or retry, and the end of a run.

4. **Fault Tolerance, Restarts & Per-Item Error Handling**:
   - A failed record does not stop the migration. It is `FAILED` on the item list with its reason, and the run goes on. The task ends `COMPLETED` when every record has an outcome.
   - Item syncs and listing pages are retried up to 2 more times on transient errors (gateway outages, network errors, or `Sync already in progress` lock contention), waiting the classifier delay capped at 60 s (5 s for lock contention); a pause or cancel stops further retries. Lock contention also covers a record that a queue job wrote while the item read it (`RecordBusyError`, same message prefix). The queue worker runs up to `QUEUE_CONCURRENCY` jobs (default 3) next to the migration, so items meet contention more often than with one queue job at a time; an item that still meets it after the two retries fails, and [retry-failed](#26-retry-failed-records) syncs it again.
   - HTTP 429 is handled differently: it pauses the site of the connection it came from (both connections of the integration for an untagged item error), shared with the queue worker and polling (`Retry-After`, capped at 15 minutes). The migration waits it out and retries without using an attempt, and a pause set by the queue or polling holds the migration before its next call to that connection (listing pages wait only for the connection they call, item syncs for both). The wait is sliced into 1 s sleeps, so pausing, cancelling or shutting down is not delayed by it. Other errors (e.g. 400/404) are not retried, and these retries are separate from the queue retry policy.
   - Skipped records count toward `processed_items` but not `success_items` or `failed_items`; the skipped count is `processedItems - successItems - failedItems`.
   - A listing error marks the task `FAILED`. It can be [resumed](#25-resume-a-migration): the list is emptied and read again from the start. A `FAILED` task with records left to sync can be resumed too.
   - **A provider that refuses or is down stops the run:** the task is `FAILED` with `Stopped at <record>, which is not synced yet: <message>`, at once for HTTP 401 and at the third record in a row for HTTP 403, a gateway outage, HTTP 500 or a network error (skipped records in between do not count; a synced record, or a failure of another kind, starts the count again). That record and the ones after it stay `PENDING`: fix the connection or wait, then resume. The one or two records that failed just before stay `FAILED`; [retry them](#26-retry-failed-records) when the migration ended. A **create** that got no clear answer (an outage, a timeout) leaves a creation whose outcome is unknown, for these records and the one the run stopped at: a retry looks for the created record and never creates a second one, so when there is none, the record fails with `Creation outcome unknown` until an operator settles it in the **Inbox** ([Resolving uncertain remote creations](api-reference.md#resolving-uncertain-remote-creations)).
   - **Maintenance:** while the [maintenance pause](configuration.md#26-maintenance-pause-maintenance_paused) or a maintenance window holds the rule, a start, resume or retry answers `409` (`Sync is paused for maintenance; resume it before starting a migration`, or for a window `<what holds it>. End the window or wait for its end before starting a migration`); a dry run is allowed. A running migration waits before its next listing page or item, stays `RUNNING` (its entry in the task list carries `maintenance`) and goes on when the maintenance ends; an item whose sync had begun finishes first.
   - **Restart, crash and shutdown:** a graceful shutdown pauses running migrations (and waits for the item in flight), and a restart or crash leaves them `PAUSED` with `pauseReason: "RESTART"`. The server never resumes one by itself. A task from a version without an item list is marked `FAILED` (start a new migration), as is a [link reconcile](api-reference.md#post-apiintegrationsidreconcile-links); a `CANCELLING` task becomes `CANCELLED`.
   - A crash between a remote write and the local outcome leaves the item `PENDING`. The resume syncs it again, and the handler finds the link, or the creation intent and its marker, so no second record is created. Jira's search needs some seconds to show a new issue, so a resume right after the crash can fail that one record with `Creation outcome unknown`; [retry-failed](#26-retry-failed-records) after the migration ended finds it.
   - A rule that is disabled, or that no longer syncs the migration's direction, pauses its running migration (`pauseReason: "RULE_CHANGED"`). Change the rule back, then resume.

5. **Item List & Skip Reasons**:
   - Every record is a row of `migration_items` with its status (`PENDING`, `SYNCED`, `SKIPPED`, `FAILED`), reason and time. Read it with [`GET /api/migration/tasks/:id/items`](#28-list-the-records-of-a-migration) or download it as [CSV](#29-export-the-records-as-csv).
   - The reason says why a record was skipped:
     - Issue type mismatch: e.g. `Issue type '[System] Change' does not match rule configured type 'Task'`
     - Trigger filter mismatch: e.g. `Did not match trigger filter (new): Labels contains "freshservice-integration"`
     - Checksum unchanged: e.g. `Already in sync (linked to Freshworks #123, checksum unchanged)`
     - Linked or being created through another connection to the same site: e.g. `Not creating a duplicate: Jira issue ABC-1 is already linked to Freshworks ticket #5 by integration 'Old rule' (…) …` (the dry run's `alreadySynced` count does not include these; see [Project Pitfalls §18](project-pitfalls.md))
     - Unmapped department, group, company, product or workspace: e.g. `Ticket department ID '12' does not match rule department ID '99'`
   - The `diagnostics` field of a task is filled only for link reconciles and for migrations made before the item list existed (the last 100 records).
   - The item list of a finished migration is deleted after the [log retention](configuration.md#24-data-retention-retention_config) period. The task and its counters stay.

6. **Pause, Cancel & History Management**:
   - **Pause** (`PAUSED`, resumable) and **cancel** (`CANCELLED`, final) both make no further provider call, but an item whose sync already began finishes it with all its writes: the task is `PAUSING` or `CANCELLING` until then (JFSHD-152). A record whose sync was not completed stays `PENDING`. A pause that arrives with the last record ends the task `COMPLETED`.
   - A `PAUSING` or `CANCELLING` task still counts as running: its rule cannot be deleted or change connections, no other migration or reconcile of the rule starts, and the task cannot be deleted or cleared. A `PAUSED` task does not count as running.
   - **Retry failed** syncs the failed records of a `COMPLETED` migration again, in the same task; its counters go back.
   - Finished tasks can be deleted one by one (`DELETE /api/migration/tasks/:id`, also a `PAUSED` one) or in bulk (`POST /api/migration/clear`, which keeps `PAUSED` tasks).

7. **Direction & Custom Querying**:
   - **`JIRA_TO_FRESH`**:
     - Default query: `project = "{jiraProjectKey}" AND issuetype = "{jiraIssueType}" ORDER BY created ASC`
     - Custom JQL can be supplied to filter by creation date ranges, labels, components, or specific statuses.
   - **`FRESH_TO_JIRA`**:
     - Default query on Freshservice: `department_id:{freshDepartmentId}` for a rule with a department, sent to `/api/v2/tickets/filter` like a typed query (30 per page, with a total); without one, every ticket of the workspace. The ticket listing refuses `department_id` with HTTP 400, and the filter endpoint accepts it although the provider reference does not list it. The filter endpoint takes no `updated_since`, and whether it returns tickets created more than 30 days ago is not checked live, so compare the dry-run total with the count in Freshservice before a large run ([Project Pitfalls §45](project-pitfalls.md)). Freshdesk has no departments: a query with `department_id` on a Freshdesk connection, alone or in a longer expression, typed or from a rule stored with a department, is refused with 400 before any request, and no task is created.
     - On Freshdesk: `company_id:{freshCompanyId}` for a rule with a company, which lists only the tickets of that company (100 per page; also when typed as the query). Freshdesk has no listing parameter for a product, group or ticket type: such a rule reads every ticket in its listing, and tickets outside the rule are reported as skipped.
     - Custom expressions use the selected platform's filter endpoint. A Freshservice rule with a workspace combines the query with `AND workspace_id:<id>` (see item 2). Invalid queries and unsupported endpoints fail without falling back to an unfiltered listing. A string such as `updated_since=...` is not parsed as a listing parameter. On Freshdesk a query other than `company_id:N` can match at most 300 tickets; for more, run one migration per `created_at` range. A migration without a query or with `company_id:N` has no such limit on Freshdesk: it reads tickets by update time, oldest first, and fails only if more than 30,000 tickets share one update time (or were updated within the last five minutes). Its dry run still counts at most 100 pages (`10000+`). Freshservice has no ticket limit either, but its API reference advises against page numbers over 500 (50,000 tickets). Provider visibility, archive and indexing restrictions still apply. A Freshservice account with workspaces needs one rule, and so one migration, per workspace: a rule without a workspace migrates the primary workspace only, and the default migration of a rule with a workspace never sends `workspace_id=0`. Changing a rule's workspace backfills nothing; run a migration for the new workspace to bring in its older tickets ([Project Pitfalls §45](project-pitfalls.md)).

---

## 2. Migration API Endpoints

All migration endpoints are exposed under the `/api/migration` path prefix and require `Authorization: Bearer <MANAGEMENT_API_TOKEN>`.

### 2.1. Dry Run / Migration Preview
Executes a read-only query against the target platform to calculate the total matching items and inspect a sample preview.

* **Method**: `POST`
* **Path**: `/api/migration/dry-run`
* **Request Body**:
  ```json
  {
    "integrationId": "d1645e22-cce7-44f2-95db-8fbbcfc656da",
    "direction": "JIRA_TO_FRESH",
    "query": "project = \"DEMO\" AND created >= \"2024-01-01\""
  }
  ```
* **Response `(200 OK)`**:
  ```json
  {
    "total": 142,
    "preview": [
      {
        "key": "DEMO-1042",
        "summary": "VPN connection drops on MacOS Sonoma",
        "status": "In Progress",
        "priority": "High",
        "created": "2024-02-14T09:30:00.000Z",
        "alreadySynced": false
      },
      {
        "key": "DEMO-1041",
        "summary": "Request for AWS Sandbox access",
        "status": "Closed",
        "priority": "Medium",
        "created": "2024-02-13T16:15:00.000Z",
        "alreadySynced": true
      }
    ]
  }
  ```

Each preview item has `alreadySynced`: `true` when a sync link already exists for the record (connection-scoped lookup, read-only). The dashboard shows it as "Already Linked" or "Ready to Sync". An unknown integration returns `404`.

For Freshworks tickets without a definitive total from the API, the dry run counts at most 100 pages; if the cap is hit it returns the count so far with `"totalCapped": true` (shown with a `+` in the dashboard: `10000+` for the unfiltered and the company listing, which read 100 tickets per page). A department or custom query returns a total.

### 2.2. Start Migration Task
Initializes and launches a background migration job.

* **Method**: `POST`
* **Path**: `/api/migration/start`
* **Request Body**:
  ```json
  {
    "integrationId": "d1645e22-cce7-44f2-95db-8fbbcfc656da",
    "direction": "FRESH_TO_JIRA",
    "query": "department_id:52000095855"
  }
  ```
* **Response `(200 OK)`**:
  ```json
  {
    "success": true,
    "task": {
      "id": "e7b0bcbb-9d7a-4ec2-9e85-3b9944a9582d",
      "integrationId": "d1645e22-cce7-44f2-95db-8fbbcfc656da",
      "direction": "FRESH_TO_JIRA",
      "query": "department_id:52000095855",
      "totalItems": 85,
      "processedItems": 0,
      "successItems": 0,
      "failedItems": 0,
      "status": "RUNNING",
      "errors": [],
      "diagnostics": [],
      "createdAt": "2026-11-05T12:00:00.000Z",
      "updatedAt": "2026-11-05T12:00:00.000Z"
    }
  }
  ```

### 2.3. List Migration Tasks
Retrieves the 50 most recent migration tasks, and every older one that is not finished, with their current progress status. Each task has `kind`: `MIGRATION`, or `RECONCILE` for a [link reconcile after a restore](api-reference.md#post-apiintegrationsidreconcile-links), which shares this list, the cancel and the delete routes.

* **Method**: `GET`
* **Path**: `/api/migration/tasks`
* **Response `(200 OK)`**:
  ```json
  {
    "tasks": [
      {
        "id": "e7b0bcbb-9d7a-4ec2-9e85-3b9944a9582d",
        "integrationId": "d1645e22-cce7-44f2-95db-8fbbcfc656da",
        "kind": "MIGRATION",
        "direction": "FRESH_TO_JIRA",
        "query": "department_id:52000095855",
        "totalItems": 85,
        "processedItems": 85,
        "successItems": 83,
        "failedItems": 2,
        "status": "COMPLETED",
        "errors": [
          "#132400: User ID 999999 not found in Jira",
          "#132451: Invalid attachment format"
        ],
        "diagnostics": [],
        "itemsStored": true,
        "listed": true,
        "resumable": false,
        "retryableItems": 2,
        "createdAt": "2026-11-05T12:00:00.000Z",
        "updatedAt": "2026-11-05T12:04:15.000Z"
      }
    ]
  }
  ```

| Field | Meaning |
|---|---|
| `itemsStored` | The task keeps an item list ([2.8](#28-list-the-records-of-a-migration)). `false` for link reconciles and for tasks made before the list existed. |
| `listed` | Every record has been listed; `totalItems` is then exact. |
| `pauseReason` | Only while `PAUSED`: `OPERATOR` (pause request), `RESTART` (restart, crash or shutdown) or `RULE_CHANGED` (the rule was disabled, or its direction changed, while the migration ran). |
| `resumable` | [Resume](#25-resume-a-migration) accepts the task: `PAUSED`, or `FAILED` with records left to list or sync. |
| `retryableItems` | Failed records of a `COMPLETED` task that [retry-failed](#26-retry-failed-records) syncs again; otherwise 0. |

### 2.4. Pause Migration Task
Asks a running migration to stop after the provider operation in flight. The task is `PAUSING` until then, and `PAUSED` after.

* **Method**: `POST`
* **Path**: `/api/migration/pause/:id`
* **Response `(200 OK)`**:
  ```json
  {
    "success": true
  }
  ```
* **404**: `Migration task is not running` (this server process does not run it, or it is already pausing or cancelling). **409**: `A link reconcile cannot be paused; cancel it instead`.

### 2.5. Resume a Migration
Continues a `PAUSED` task, or a `FAILED` one with records left to list or sync, on the rule as it is stored now. Records that already have an outcome are not touched. The query of the task stays. If the listing was not finished, it runs again (with the rule's current default query when the task has none).

* **Method**: `POST`
* **Path**: `/api/migration/resume/:id`
* **Response `(202 Accepted)`**:
  ```json
  {
    "success": true,
    "task": { "id": "e7b0bcbb-9d7a-4ec2-9e85-3b9944a9582d", "status": "RUNNING" }
  }
  ```
  `task` is the full task object of [2.3](#23-list-migration-tasks).
* **404**: `Migration task not found` or `Integration rule not found`.
* **400**: the rule is disabled, a connection is missing, or the rule's direction does not allow the task's direction.
* **409**: the task cannot be resumed (`This migration cannot be resumed; start a new one`), it is a link reconcile, another migration or reconcile of the rule runs, maintenance holds the rule, the rule's stored configuration or a connection cannot be read, or the rule reads its source from another site now (`The rule reads Jira from another site now; start a new migration`, or the same for Freshworks).
* **503**: the server is shutting down.

### 2.6. Retry Failed Records
Syncs the failed records of a `COMPLETED` migration again, in the same task. They go back to `PENDING` and the counters go back with them.

* **Method**: `POST`
* **Path**: `/api/migration/retry-failed/:id`
* **Response `(202 Accepted)`**: as [resume](#25-resume-a-migration).
* **Refusals**: as [resume](#25-resume-a-migration); a task without failed records answers 409 `This migration has no failed records to retry`.

### 2.7. Cancel, Delete and Clear

#### Cancel Migration Task
Stops an in-progress or pausing migration for good: no further provider call starts, and the task is `CANCELLING` until the item sync in flight ends, then `CANCELLED`. A task that is not running in this process (also one already `CANCELLING` or `PAUSED`) answers 404 (`Migration task is not running`). To give up a `PAUSED` task, delete it.

* **Method**: `POST`
* **Path**: `/api/migration/cancel/:id`
* **Response `(200 OK)`**:
  ```json
  {
    "success": true
  }
  ```

#### Delete Migration Task
Deletes a migration task and its item list from SQLite. Any task that is not `RUNNING`, `PAUSING` or `CANCELLING` can be deleted; those are refused with 409 (`Cannot delete a migration task that has not stopped; cancel it first or wait for it to stop`), so cancel it and wait for it to turn `CANCELLED` first.

* **Method**: `DELETE` or `POST`
* **Path**: `/api/migration/tasks/:id` (or `/api/migration/tasks/:id/delete`)
* **Response `(200 OK)`**:
  ```json
  {
    "success": true
  }
  ```

#### Clear Finished Migration Tasks
Bulk deletes all migration tasks whose status is `COMPLETED`, `FAILED`, or `CANCELLED`. `PAUSED` tasks stay.

* **Method**: `POST`
* **Path**: `/api/migration/clear`
* **Response `(200 OK)`**:
  ```json
  {
    "success": true,
    "cleared": 4
  }
  ```

### 2.8. List the Records of a Migration
One page of the item list, in processing order.

* **Method**: `GET`
* **Path**: `/api/migration/tasks/:id/items`
* **Query**: `status` (`PENDING`, `SYNCED`, `SKIPPED`, `FAILED`), `q` (up to 200 characters; matches the record or its reason, ignoring case), `limit` (1 to 500, default 100), `after` (the `nextAfter` of the previous page).
* **Response `(200 OK)`**:
  ```json
  {
    "items": [
      { "id": 12, "itemKey": "#132400", "status": "FAILED", "reason": "User ID 999999 not found in Jira", "timestamp": "2026-11-05T12:01:10.000Z" }
    ],
    "nextAfter": null
  }
  ```
  `itemKey` is the Jira key, or `#` and the ticket id. A `PENDING` item has `reason: null` and `timestamp: null`. A task without an item list, or whose list retention removed, answers an empty page.
* **400**: `Invalid migration items query`. **404**: `Migration task not found`.

### 2.9. Export the Records as CSV
Every record of the migration, also the `PENDING` ones.

* **Method**: `GET`
* **Path**: `/api/migration/tasks/:id/export`
* **Response `(200 OK)`**: `text/csv` attachment `migration-<id>.csv` with a UTF-8 byte order mark and the columns `record,status,reason,finishedAt,recordUrl`.
* **404**: `Migration task not found`. **409**: `This task keeps no item list to export`.

---

## 3. External Configuration Importer (`externalConfigImporter.ts`)

Migrating from an existing integration to this native sync engine can be performed seamlessly using `externalConfigImporter.ts`. The importer parses exported JSON configurations into native `IntegrationRule` structures without requiring manual schema re-entry.

### Architectural Mapping

```
 External JSON Structure                      Native IntegrationRule
+------------------------------------+        +-----------------------------------+
| triggers.left.configuration.project| -----> | jiraProjectKey                    |
| triggers.left.itemsFilters         | -----> | triggerFilters.jiraFilters        |
| triggers.right.itemsFilters        | -----> | triggerFilters.freshFilters       |
| types[].statusTransitionConfig     | -----> | statusMappings                    |
| types[].properties[priority]       | -----> | priorityMappings                  |
| types[].properties[user/reporter]  | -----> | userSync & fallbacks              |
| types[].propertiesConfiguration    | -----> | fieldMappings & lifecycle flags   |
| types[].advancedConfiguration      | -----> | jiraCustomFieldForTicketId        |
+------------------------------------+        +-----------------------------------+
```

### Parsed Components & Behaviors

#### 1. Trigger Filters (`itemsFilters`)
Extracts scoped filter sets from `triggers.left.itemsFilters` and `triggers.right.itemsFilters` into `TriggerFilterScope` (`all`, `newItems`, `synced`):
* **Lifecycle Partitioning**: `sets.all` $\rightarrow$ `all` (applies to initial creation and updates), `sets.newItems` $\rightarrow$ `newItems` (applies only when creating), `sets.synced` $\rightarrow$ `synced` (applies only when updating existing links).
* **Field Resolution**: Identifies field by `internalFieldId`, `id`, `fieldId`, or `name`.
* **Operator Normalization**:
  * `EQUALS`, `=`, `==` $\rightarrow$ `EQUALS`
  * `NOTEQUALS`, `!=`, `<>` $\rightarrow$ `NOT_EQUALS`
  * `STARTSWITH` $\rightarrow$ `STARTS_WITH`
  * `NOTCONTAINS` ("not contains") $\rightarrow$ `NOT_CONTAINS` (previously mapped silently to `CONTAINS`)
  * `ISEMPTY` ("is empty") $\rightarrow$ `IS_EMPTY`, `ISNOTEMPTY` ("is not empty") $\rightarrow$ `IS_NOT_EMPTY`
  * `IN` $\rightarrow$ `IN` (array values are joined with `,`)
  * Default $\rightarrow$ `CONTAINS`
* **Flat output**: The importer produces flat condition lists; groups are not generated.
* **Deduplication**: Filters duplicate conditions across overlapping sets.

#### 2. Status Transition Mappings & Creation Defaults
Parses `type.statusTransitionConfiguration.groups`:
* Maps Jira status names (e.g. `'Pending Third-Party'`) to Freshworks numeric statuses (e.g. `6`).
* Identifies creation defaults:
  * Compares status against `statusTransitionConfiguration.defaults.left.value` or `defaults.right.value`.
  * Flags matching items with `isCreationDefault: true`.
  * When syncing, creation defaults are only set upon ticket/issue creation and do not override existing values during updates.

#### 3. Priority Mappings
Finds the `priority` property from `propertiesConfiguration.properties`:
* Maps Jira priority names (`Low`, `Medium`, `High`, `Highest`) to Freshworks priority integers (`1`, `2`, `3`, `4`).
* Assigns the direction based on property direction or type-level direction.

#### 4. User Mappings & Fallback Accounts
Finds user properties (`reporter`, `User` internal types):
* Maps Jira user account IDs (`jiraAccountId`) and display names to Freshworks numeric user IDs (`freshUserId`).
* Extracts fallback identities from `userProp.defaults`:
  * Jira fallback: `defaults.left.value` (when mode is not `'Skip'`).
  * Freshworks fallback: `defaults.right.value` (when mode is not `'Skip'`).

#### 5. Custom Field Rules & Lifecycle Flags
Iterates through all non-system properties in `propertiesConfiguration.properties`:
* **Field Normalization**: Maps `title` to `summary` (Jira) and `subject` (Freshworks).
* **Direction**: Maps `toleft`/`left` $\rightarrow$ `FRESH_TO_JIRA`, `toright`/`right` $\rightarrow$ `JIRA_TO_FRESH`, otherwise `BIDIRECTIONAL`.
* **Lifecycle Flags**:
  * `syncOnCreate`: Extracted from `p.options?.left?.onCreate` (defaults to `true`).
  * `syncOnUpdate`: Extracted from `p.options?.left?.onUpdate` (defaults to `true`).
* **Empty Fallbacks & Creation Defaults**:
  * `emptyFallback`: Parsed from `p.empty.left` / `p.empty.right`. Used when a field is empty during regular updates.
  * `defaultValueOnCreate`: Parsed from `p.defaults.left.value` / `p.defaults.right.value` when mode is not `'Skip'`. Applied **only** on entity creation.
* **Value Mappings**: Transforms option groups into array of `{ from, to }` entries. Supports bidirectional transformations between choice IDs and label strings.

#### 6. Cross-System ID Linking
* **Ticket ID Linking in Jira**: Analyzes `advancedConfiguration.postCreate.left` or predefined properties to determine the Jira custom field where the Freshworks ticket ID is stored (e.g. `customfield_10185`).
* **Validation and Skips**: A missing Jira project key, or a type without a Jira issue type, is rejected (HTTP 400 from the API). Status and priority groups whose Freshworks value is empty, `null` or boolean, or whose Jira name is empty, are skipped rather than imported as `0`/`"undefined"`. User mappings and the fallback Freshworks user require a positive integer ID. Field mappings with an empty Jira or Freshworks field name are skipped. The ticket ID field is only matched by a property name containing "ticket id" (or `${right.id}`/a standalone `id` in the post-create payload); no tenant-specific field is assumed.
* **Disabled on Import**: Every imported rule is saved with `enabled: false`, whatever its status in the source configuration, so polling does not start until an operator reviews and enables it.
* **Issue Key Linking in Freshworks**: Inspects mappings for Jira `key` linked to Freshworks fields (e.g. `thirdparty_ticket_id`).

### API Endpoint for Importer

Imports external configuration directly into integration rules (saved disabled). The configuration carries no connections: new rules start unassigned, and a rule that replaces an existing one keeps its connections.

* **Method**: `POST`
* **Path**: `/api/integrations/import/external`
* **Request Body**: Raw exported JSON configuration payload
* **Response `(200 OK)`**:
  ```json
  {
    "success": true,
    "count": 2,
    "integrations": [
      {
        "id": "e2c3fe58-3965-4f35-9f5a-c567cfcb1212",
        "name": "DEMO ([System] Incident) ⟷ Freshworks (Incident)",
        "enabled": false,
        "jiraProjectKey": "DEMO",
        "jiraIssueType": "[System] Incident",
        "freshTicketType": "Incident",
        "direction": "BIDIRECTIONAL",
        "statusMappings": [...],
        "priorityMappings": [...],
        "fieldMappings": [...]
      }
    ],
    "warnings": []
  }
  ```
  `warnings` is always an array. A non-empty `triggers.right.configuration.query` is not imported (the hub does not evaluate Freshworks query strings, and importing it silently would widen the rule's scope), so it is reported here; recreate it as Freshworks trigger filters before enabling the rule.

### Linking the existing pairs when moving from another tool

The records the previous tool already paired have to be linked before their rule runs, or the sync creates a second copy of each one that changes. The order is:

1. Import or create the rule and leave it off.
2. Finish its status, priority, user and field mappings. A mapping changed after linking is applied to the linked pairs ([Project Pitfalls §49](project-pitfalls.md)).
3. Link the pairs from a CSV file with **Link pairs from CSV** on the Synced issues page. Sync Hub checks every row first and links the ready ones after a confirmation; nothing is written to Jira or Freshworks, and existing comments, notes and attachments are not copied ([Sync Engine §17](sync-engine.md#bulk-link-from-a-csv)).
4. Turn the rule on.

The file is UTF-8 CSV with a header that names the columns `jira_key` and `fresh_ticket_id`, separated by a comma or a semicolon; other columns are ignored. It holds at most 1,000 rows and 1 MB, so a longer list is split into several files. Excel makes dates of the keys of a project named like a month (`MAR-2025`); import that column as text.

```csv
jira_key,fresh_ticket_id
ITSM-104,2048
ITSM-105,2050
```

The check proves that both records exist and can be linked, not that they belong together, and there is no bulk undo: pairs are unlinked one by one. It does not check the rule's Freshworks routing, JQL filter or trigger filters: a linked record that does not match a filter is skipped by later syncs.

### Sync Hub export/import

Rules can also be moved between Sync Hub instances in the product's own format (`GET /api/integrations/export`, `GET /api/integrations/:id/export`, `POST /api/integrations/import`; see the [API Reference](api-reference.md)). The file is `{ "format": "jira-fresh-sync-hub/integrations", "version": 1, "exportedAt", "integrations": [...] }`. Ids, timestamps and connection IDs are not exported (connections are instance-specific); each rule's slug and the names of its connections are, for [declarative apply](#declarative-apply-config-as-code), and so is its `organization` (`{ folder, tags }`, the folder by name; [Configuration §3.15](configuration.md#315-folders-and-rule-tags)), which is organization of the Sync rules page only and not a rule setting. Imported rules always get new ids, no connections, and are saved disabled (`enabled: false`), the same policy as the external importer; assign a Jira and a Freshworks connection and enable each one after review. Import keeps the slugs and refuses a slug that a stored rule already has. It sets each rule's folder and tags from `organization`, creating a folder that no folder of that name (without regard to letter case) matches; a file without `organization` (an older export) imports the rules with no folder and no tags. The whole file is validated first, so an invalid item imports nothing.

### Declarative apply (config as code)

Rules can be kept in Git and applied to an instance (JFSHD-165). `POST /api/integrations/apply` creates or updates the rules of an export file, matched by their config slug, all or nothing; `POST /api/integrations/apply/dry-run` returns the same plan without saving ([API Reference](api-reference.md#post-apiintegrationsapply)). The [`sync-hub` CLI](tools-and-scripts.md#5-sync-hub-cli) wraps both for scripts and CI. Rules and limits: [Project Pitfalls §41](project-pitfalls.md#41-declarative-apply-matches-by-slug-builds-from-the-file-alone-and-saves-all-or-nothing).

* **Slugs**: apply matches each rule of the file with the stored rule of the same `slug`, never by id or name. Set a slug on every rule before exporting it (apply refuses a file in which a rule has none): **Config slug** in the rule editor ([Configuration §4](configuration.md#4-setup-wizard-dashboard-ui)) or `slug` in `POST /api/integrations`. A slug that no stored rule has creates a rule, so before the first apply give the rules that already exist on the target the same slugs; otherwise apply creates a disabled copy next to each.
* **Connections by name**: the export names each rule's connections (`jiraConnectionName`, `freshConnectionName`), and apply assigns the connection of that name and type. Give the connections of both instances the same names, each name used by one connection of its type. A rule without a name keeps its connections; a new rule then has none.
* **Whole rules**: each rule is built from the file alone, so a setting the file leaves out takes its default, not the stored value. Edit an exported file rather than writing partial rules.
* **Folders and tags**: a rule with `organization` gets exactly that folder (found by name without regard to letter case, created when missing) and these tags; a rule without it (a file exported by an earlier version) keeps its stored folder and tags, so applying an old file does not strip them. A folder or tag difference counts as a change in the plan (**Folder**, **Rule tags**), but it is not a rule write: no `APPLY` revision is recorded and `updatedAt` stays. A new rule starts in the file's folder, with its tags. Apply never deletes a folder.
* **What apply never does**: delete a rule missing from the file, enable or disable a rule (the file's `enabled` is ignored and a new rule is created disabled; enable it on the instance after review), or write to Jira or Freshworks.
* **Site-specific values**: mappings are copied as they are. Custom field ids (`customfield_10050`, `cf_jira_key`), Jira account ids, Freshworks agent, workspace, group, department, company and product ids, ticket types and Jira status and priority names must be the same on both instances. When staging and production use different sites, check that these match, or keep one file per instance; the [rule preview](sync-engine.md#rule-preview-dry-run) on the target shows what a rule would write before it is enabled.

Workflow, staging → Git → production:

1. Change and test the rules on the staging instance.
2. Export them: `sync-hub config export rules.json` (with `SYNC_HUB_URL` and `MANAGEMENT_API_TOKEN` of staging). The file has no `exportedAt`, so a commit shows only real changes. Commit it in a pull request.
3. On the pull request, CI runs `sync-hub config diff rules.json` against production. Exit code `0` means no changes, `2` changes (the plan is printed), `1` an error or a rule that cannot be applied.
4. After the merge, CI runs `sync-hub config apply rules.json` against production. Each created or updated rule records an `APPLY` revision (a change of only its folder and tags records none), which the rule's **History** shows and can restore ([Sync Engine §18](sync-engine.md#18-rule-history-and-rollback)).

A GitHub Actions example with the published image (use the version the instance runs; inside the container the CLI is `/app/dist/cli/syncHub.js`). `SYNC_HUB_URL` is a repository variable with the production URL, which the runner must reach over HTTPS ([Deployment](deployment.md#network-exposure-ssh-tunneling-and-tls)). There is no read-only token: the dry run takes the full management token, so a job that can run `diff` can also apply, or call any other management route. A `pull_request` workflow runs the workflow file of the pull request's branch, so anyone who can push a branch to the repository can change what the diff job does with the token (pull requests from forks get no secrets). Keep `MANAGEMENT_API_TOKEN` as a secret of a GitHub environment (here `production`) that both jobs use, with required reviewers: every plan and every apply then waits for an approval. Leave the diff job without the environment only when everyone with write access may change the production rules anyway.

```yaml
name: sync-hub-config
on:
  pull_request:
    paths: [rules.json]
  push:
    branches: [main]
    paths: [rules.json]

env:
  IMAGE: ghcr.io/otolochko/jira-freshservice-sync:X.Y.Z   # the version the instance runs
  SYNC_HUB_URL: ${{ vars.SYNC_HUB_URL }}

jobs:
  diff:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    environment: production   # holds the token; required reviewers approve each run
    env:
      MANAGEMENT_API_TOKEN: ${{ secrets.MANAGEMENT_API_TOKEN }}
    steps:
      - uses: actions/checkout@v4
      - name: Plan
        run: |
          status=0
          docker run --rm -e SYNC_HUB_URL -e MANAGEMENT_API_TOKEN -v "$PWD:/work" -w /work "$IMAGE" \
            node /app/dist/cli/syncHub.js config diff rules.json || status=$?
          # 2 means the file changes the rules: the plan is above, the job passes.
          if [ "$status" -eq 2 ]; then echo "::notice::rules.json changes the production rules"; exit 0; fi
          exit "$status"
  apply:
    if: github.event_name == 'push'
    runs-on: ubuntu-latest
    environment: production
    env:
      MANAGEMENT_API_TOKEN: ${{ secrets.MANAGEMENT_API_TOKEN }}
    steps:
      - uses: actions/checkout@v4
      - name: Apply
        run: |
          docker run --rm -e SYNC_HUB_URL -e MANAGEMENT_API_TOKEN -v "$PWD:/work" -w /work "$IMAGE" \
            node /app/dist/cli/syncHub.js config apply rules.json
```

Without Docker, build the CLI in a checkout of this repository at the instance's version (`npm ci && npm run build`) and run `node dist/cli/syncHub.js config diff path/to/rules.json` there.

---

## 4. Verification Test Suite (`externalImportVerification.test.ts`)

The project includes an end-to-end verification test suite (`src/tests/externalImportVerification.test.ts`, a node:test suite run by `npm test`) that asserts all conversion and execution behaviors against real-world configuration fixtures.

### What is Verified

1. **Rule Extraction**:
   - Confirms that Incident and Service Request rules are cleanly separated and assigned appropriate project keys (`DEMO`), issue types (`[System] Incident`, `[System] Service request`), and directions (`BIDIRECTIONAL`).
   - Asserts linking fields: `jiraCustomFieldForTicketId = 'customfield_10185'`, `freshCustomFieldForIssueKey = 'thirdparty_ticket_id'`.

2. **Status Transition & Creation Defaults**:
   - Verifies 4 status mappings for Incidents and 5 for Service Requests.
   - Asserts that `'Pending Third-Party'` (Freshworks status `6`) is tagged with `isCreationDefault: true` in the Incident rule, while `'Open'` (Freshworks status `2`) is tagged with `isCreationDefault: true` in the Service Request rule.

3. **Priority Mappings**:
   - Asserts 1-to-1 mapping for `Low` (1), `Medium` (2), `High` (3), and `Highest` (4).

4. **User Mappings with Fallbacks**:
   - Verifies mapping of specific user accounts (e.g. Jira account `61dc00000000000000000001` $\rightarrow$ Freshworks user `10000000001`).
   - Verifies fallback user IDs (`fallbackJiraAccountId = '712020:00000000-0000-4000-8000-000000000099'`, `fallbackFreshUserId = 10000000099`).

5. **Value Mapping & Transformation Logic in SyncEngine**:
   - Asserts field transformations between Jira custom choice IDs (`10279`) and Freshworks category labels (`"Application (ID: 52000095855)"`).
   - Tests both ID-based matching and plain-text name matching in both sync directions.

6. **Lifecycle Flags (`syncOnCreate`, `syncOnUpdate`, `defaultValueOnCreate`, `emptyFallback`)**:
   - Asserts that fields configured with `syncOnCreate: false` are omitted during initial creation, and included on subsequent updates.
   - Asserts that fields configured with `syncOnUpdate: false` are sent on creation, but never modified on updates.
   - Asserts that `defaultValueOnCreate` is applied strictly during creation, while `emptyFallback` is used during updates when a value is omitted.
