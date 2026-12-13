# Migration & Configuration Import Guide

This document provides a comprehensive guide to historical data migration and third-party configuration import in the **Jira ⟷ Freshworks (Freshservice/Freshdesk)** synchronization engine.

---

## 1. Historical Migration Engine (`migrationEngine.ts`)

The Historical Migration Engine is designed for bulk backfilling and historical synchronization of existing Jira issues and Freshworks tickets. It allows organizations to populate an initial dataset when onboarding the sync engine or migrating tickets across platforms using the same mapping and deduplication engine as scheduled polling.

### Architectural Overview

```
                      +-----------------------------+
                      |       Client / Admin        |
                      +--------------+--------------+
                                     |
               POST /dry-run         | POST /start
                                     v
                       +-------------+-------------+
                       |      MigrationEngine      |
                       +------+--------------+-----+
                              |              |
             Estimate & Count |              | Background Batch Loop
                              v              v
                     +--------+--+      +----+------------------+
                     | Jira / FS |      | SyncEngine            |
                     | Search    |      | - handleJiraEvent()   |
                     +-----------+      | - handleFreshEvent()  |
                                        +----+------------------+
                                             |
                                             v
                                  +----------+---------+
                                  | AppDatabase        |
                                  | (migration_tasks)  |
                                  +--------------------+
```

### Connections

A migration runs for one integration and uses that integration's Jira and Freshworks connections (clients and bot identities), so the integration must have both assigned. Dry-run and start fail with `Jira or Freshworks connection is missing` otherwise. Created links are scoped to those connections, and the connections of an integration cannot be changed once it has links.

### Key Capabilities

1. **Dry-Run Preview**:
   - Queries the source system using the configured integration criteria or custom query string.
   - Computes total matching items without executing any synchronization actions.
   - Returns a slice of the first 10 matching records for user inspection.
   - Uses Jira Cloud `/rest/api/3/search/jql` with `/rest/api/3/search/approximate-count` when a count is absent. Cloud totals may be estimates; dry-run previews do not evaluate every sync-handler filter or predict exact creates/updates.

2. **Asynchronous Background Processing & Cursor Pagination**:
   - When a migration starts, the engine records a task in SQLite with status `RUNNING`.
   - The migration task runs in the background detached from the HTTP request thread.
   - Items are processed page by page:
     - **Jira to Freshworks**: Uses cursor-based `nextPageToken` pagination on Jira Cloud (`/rest/api/3/search/jql`) and falls back automatically to offset pagination (`startAt`, `pageSize = 25`) on Jira Data Center/Server.
     - **Freshworks to Jira**: Iterates through pages of 30 tickets. Completeness is checked against the number of tickets the API returned (before local department filtering), so tickets dropped by the department scope do not cause an "incomplete result set" failure. Standard and department listings set `updated_since=1970-01-01T00:00:00Z` to include older tickets; department scope is also checked on each returned ticket. Custom expressions use Freshservice `/api/v2/tickets/filter` or Freshdesk `/api/v2/search/tickets`.
   - Includes a courtesy rate-limiting pause (`500ms`) between batch iterations to avoid hitting remote API rate limits.
   - Operating schedule constraints (`ScheduleDeferredError`) are bypassed for migration, treating it as an intentional admin batch action.

3. **Progress, Metrics Tracking & Audit Logging**:
   - Tracks metrics in real-time in the `migration_tasks` table:
     - `total_items`: Total number of items estimated during start/dry-run (dynamically updated if processing exceeds estimate).
     - `processed_items`: Total items processed so far.
     - `success_items`: Count of handlers reporting a successful sync (may include auxiliary work with unchanged fields).
     - `failed_items`: Count of items that raised errors.
     - `status`: Current state (`QUEUED`, `RUNNING`, `COMPLETED`, `FAILED`, `CANCELLED`).
     - `errors`: Rolling log of the last 50 failure errors (`[key]: [message]`).
   - If the item count cannot be obtained at start, the migration still runs: `totalItems` stays 0, the first entry of `errors` is `Item count unavailable: <message>`, and the start log says the count is unavailable.
   - Synchronizes execution events into the `sync_logs` table (Activity logs tab) upon task startup, completion, or unexpected batch failure for end-to-end auditability.

4. **Fault Tolerance & Per-Item Error Handling**:
   - An individual item failure does not terminate the batch migration.
   - Item syncs and page fetches are retried up to 2 more times on transient errors (gateway outages, network errors, or `Sync already in progress` lock contention), waiting the classifier delay capped at 60 s (5 s for lock contention); cancelling the task stops further retries. For Freshworks → Jira items, lock contention also covers a ticket that a queue job wrote while the item read it (`RecordBusyError`, same message prefix); Jira → Freshworks items use the issue objects of the search page, which can be minutes old, and are not checked against writes made since ([Project Pitfalls §35](project-pitfalls.md)). The queue worker runs up to `QUEUE_CONCURRENCY` jobs (default 3) next to the migration, so items meet contention more often than with one queue job at a time; an item that still meets it after the two retries fails and is listed in the task errors (sync it again with a manual sync, or let polling pick it up when it changes). HTTP 429 is handled differently: it pauses the site of the connection it came from (both connections of the integration for an untagged item error), shared with the queue worker and polling (`Retry-After`, capped at 15 minutes); migration waits it out and retries without consuming an attempt, and a pause set by the queue or polling likewise holds migration before its next call to that connection (page fetches wait only for the connection they call, item syncs for both). The wait is sliced into 1 s sleeps, so cancelling or shutting down is not delayed by it. Other errors (e.g. 400/404) are not retried, and these retries are separate from the queue retry policy. Errors are caught per issue/ticket, recorded with item identifiers (e.g. `DEMO-123: Request timeout`), and appended to the task error list.
   - Skipped entities count toward `processed_items` but not `success_items` or `failed_items`; skipped count can be derived as `processedItems - successItems - failedItems`.
   - The task status transitions to `COMPLETED` once all pages are processed, even if individual item failures occurred. A listing/page failure marks the overall task `FAILED`.
   - Shutdown cancels further items and waits for current operations. A crash/restart marks interrupted `RUNNING` tasks `FAILED`; start a new migration to continue. There is no persisted pagination checkpoint resume.

5. **Item Execution Diagnostics & Skip Reason Transparency**:
   - Each item inspected during migration records structured item diagnostics (`MigrationItemDiagnostic`: `{ itemKey, status, reason, timestamp }`) stored in `migration_tasks.diagnostics`.
   - Explains exactly why any item was skipped:
     - Issue type mismatch: e.g. `Issue type '[System] Change' does not match rule configured type 'Task'`
     - Trigger filter mismatch: e.g. `Did not match trigger filter (new): Labels contains "freshservice-integration"`
     - Checksum unchanged: e.g. `Already in sync (linked to Freshworks #123, checksum unchanged)`
     - Linked or being created through another connection to the same site: e.g. `Not creating a duplicate: Jira issue ABC-1 is already linked to Freshworks ticket #5 by integration 'Old rule' (…) …` (the dry run's `alreadySynced` count does not include these; see [Project Pitfalls §18](project-pitfalls.md))
     - Unmapped department/group or disabled rule: e.g. `Ticket department ID '12' does not match rule department ID '99'`
     - Direction mismatch: e.g. `Rule direction is one-way Jira ⟶ Freshworks`
   - In the Web Dashboard:
     - Clicking on any breakdown badge (`X ok`, `X skip`, `X err`) or KPI tile opens the Migration Details Modal pre-filtered to that status.
     - Full item search, filter tabs (`All`, `Synced`, `Skipped`, `Failed`), and one-click JSON clipboard export are available.

6. **Task Cancellation & History Management**:
   - Running tasks can be aborted dynamically via the cancellation API or engine method.
   - Cancel and wait for in-flight work before individually deleting task history. Finished tasks can be individually deleted (`DELETE /api/migration/tasks/:id`) or bulk-cleared (`POST /api/migration/clear`) directly from the UI or REST API.

7. **Direction & Custom Querying**:
   - **`JIRA_TO_FRESH`**:
     - Default query: `project = "{jiraProjectKey}" AND issuetype = "{jiraIssueType}" ORDER BY created ASC`
     - Custom JQL can be supplied to filter by creation date ranges, labels, components, or specific statuses.
   - **`FRESH_TO_JIRA`**:
     - Default query: `department_id:{freshDepartmentId}`
     - Custom expressions use the selected platform's filter endpoint. Invalid queries and unsupported endpoints fail without falling back to an unfiltered listing. A string such as `updated_since=...` is not parsed as a listing parameter. Freshdesk filtered searches are limited to 300 results; narrow the query if it exceeds this limit. Freshdesk standard listings are limited to 300 pages and fail if another page would be required. Provider workspace, visibility, archive and indexing restrictions still apply.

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

For Freshworks tickets without a definitive total from the API, the dry run counts at most 100 pages; if the cap is hit it returns the count so far with `"totalCapped": true` (shown as `3000+` in the dashboard).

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
      "createdAt": "2026-11-05T12:00:00.000Z",
      "updatedAt": "2026-11-05T12:00:00.000Z"
    }
  }
  ```

### 2.3. List Migration Tasks
Retrieves up to the 50 most recent migration tasks and their current progress status. Each task has `kind`: `MIGRATION`, or `RECONCILE` for a [link reconcile after a restore](api-reference.md#post-apiintegrationsidreconcile-links), which shares this list, the cancel and the delete routes.

* **Method**: `GET`
* **Path**: `/api/migration/tasks`
* **Response `(200 OK)`**:
  ```json
  {
    "tasks": [
      {
        "id": "e7b0bcbb-9d7a-4ec2-9e85-3b9944a9582d",
        "integrationId": "d1645e22-cce7-44f2-95db-8fbbcfc656da",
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
        "createdAt": "2026-11-05T12:00:00.000Z",
        "updatedAt": "2026-11-05T12:04:15.000Z"
      }
    ]
  }
  ```

### 2.4. Cancel Migration Task
Stops an in-progress background migration task.

* **Method**: `POST`
* **Path**: `/api/migration/cancel/:id`
* **Response `(200 OK)`**:
  ```json
  {
    "success": true
  }
  ```

### 2.5. Delete Migration Task
Deletes a migration task history record from SQLite. The deletion endpoint does not cancel execution or enforce a finished status: cancel and wait for in-flight work before deleting an active task.

* **Method**: `DELETE` or `POST`
* **Path**: `/api/migration/tasks/:id` (or `/api/migration/tasks/:id/delete`)
* **Response `(200 OK)`**:
  ```json
  {
    "success": true
  }
  ```

### 2.6. Clear Finished Migration Tasks
Bulk deletes all migration tasks whose status is `COMPLETED`, `FAILED`, or `CANCELLED`.

* **Method**: `POST`
* **Path**: `/api/migration/clear`
* **Response `(200 OK)`**:
  ```json
  {
    "success": true,
    "cleared": 4
  }
  ```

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

### Sync Hub export/import

Rules can also be moved between Sync Hub instances in the product's own format (`GET /api/integrations/export`, `GET /api/integrations/:id/export`, `POST /api/integrations/import`; see the [API Reference](api-reference.md)). The file is `{ "format": "jira-fresh-sync-hub/integrations", "version": 1, "exportedAt", "integrations": [...] }`. Ids, timestamps and connection IDs are not exported (connections are instance-specific). Imported rules always get new ids, no connections, and are saved disabled (`enabled: false`), the same policy as the external importer; assign a Jira and a Freshworks connection and enable each one after review. The whole file is validated first, so an invalid item imports nothing.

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
