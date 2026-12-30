# External Integrations Architecture & API Specifications

This document outlines the external API integrations used by the Jira ⟷ Freshworks Synchronization Engine (`jira-freshservice-sync`). It provides detailed protocol specifications, endpoint inventories, payload schemas, document format translations, and incident notification dispatch mechanisms.

---

## Table of Contents

1. [Jira REST API v3 Integration](#1-jira-rest-api-v3-integration)
   - [Authentication & Client Initialization](#jira-authentication--client-initialization)
   - [API Endpoint Reference](#jira-api-endpoint-reference)
   - [Issue CRUD & State Transitions](#issue-crud--state-transitions)
   - [Remote Issue Links (Clickable Linkage)](#remote-issue-links-clickable-linkage)
   - [Comments & Attachments Transfer](#jira-comments--attachments-transfer)
2. [Freshworks REST API v2 Integration](#2-freshworks-rest-api-v2-integration)
   - [Multi-Platform Support (Freshservice vs Freshdesk)](#multi-platform-support-freshservice-vs-freshdesk)
   - [Authentication Method](#freshworks-authentication-method)
   - [API Endpoint Reference](#freshworks-api-endpoint-reference)
   - [Task Synchronization (Child Tasks)](#task-synchronization-child-tasks)
3. [ADF (Atlassian Document Format) Conversion](#3-adf-atlassian-document-format-conversion)
   - [ADF → HTML Translation (`adfToHtml`)](#adf--html-translation-adftohtml)
   - [ADF → Plain Text Translation (`adfToText`)](#adf--plain-text-translation-adftotext)
   - [Text → ADF Translation (`textToAdf`)](#text--adf-translation-texttoadf)
4. [Alert Channels & Notification Subsystem](#4-alert-channels--notification-subsystem)
   - [Slack Connector (Block / Attachment Format)](#1-slack-connector-slack)
   - [Microsoft Teams (Office 365 Connector MessageCards, deprecated)](#2-microsoft-teams-connector-teams-legacy)
   - [Microsoft Teams Workflows (Adaptive Cards)](#5-microsoft-teams-workflows-teams_workflow)
   - [Opsgenie / Jira Service Management Operations](#6-opsgenie-opsgenie)
   - [Generic Webhook (PagerDuty / Opsgenie Integration)](#3-generic-webhook-generic_webhook)
   - [Discord (Incoming Webhook)](#4-discord-discord)
   - [2-Minute Deduplication Rate Limiting](#2-minute-deduplication-rate-limiting)
5. [Code Reference Map](#5-code-reference-map)
6. [HTTP Tracing](#6-http-tracing)

---

## 1. Jira REST API v3 Integration

The Jira client ([`JiraClient`](../src/services/jira/jiraClient.ts)) communicates with REST API v3. It has a legacy search fallback but no general REST v2 adapter for Jira Data Center; validate the required endpoints for the target instance.

### Jira Authentication & Client Initialization

Authentication uses HTTP Basic Auth with an Atlassian account email address and an API token generated via Atlassian account security settings. The credentials come from the Jira [connection](configuration.md#21-connections) of the integration being processed; the engine keeps one client per connection, so several Jira sites can be used side by side:

- **Header Format**: `Authorization: Basic base64(email:apiToken)`
- **Scoped tokens / service accounts**: when the connection has a `cloudId`, every call goes to `https://api.atlassian.com/ex/jira/{cloudId}` instead of the site URL (same Basic header). The cloud ID is read once, when the connection is saved, with an anonymous `GET https://<site>.atlassian.net/_edge/tenant_info` (HTTPS `*.atlassian.net` only, no redirects, 10 s timeout). Attachment `content` URLs then come back in gateway form, and the downloader sends the credential only to paths under this connection's `/ex/jira/{cloudId}/`. See [Configuration](configuration.md#service-accounts-and-scoped-api-tokens).
- **Rejected credentials**: on the site URL, Jira Cloud answers them like an anonymous request (404 for an issue, 200 with an empty result for a search) with the header `X-Seraph-LoginReason: AUTHENTICATED_FAILED`. The client turns such an answer into HTTP 401 ([Project Pitfalls §16](project-pitfalls.md)).
- **Timeout**: 30,000 ms
- **Base Client Construction**:
  ```typescript
  const authHeader = `Basic ${Buffer.from(`${config.email}:${config.apiToken}`).toString('base64')}`;
  this.apiBase = config.cloudId ? `${JIRA_API_GATEWAY}/${config.cloudId}` : config.baseUrl.replace(/\/+$/, '');

  this.client = axios.create({
    baseURL: this.apiBase,
    headers: {
      Authorization: authHeader,
      Accept: 'application/json',
      'Content-Type': 'application/json'
    },
    timeout: 30000
  });
  ```

---

### Jira API Endpoint Reference

| Category | HTTP Method | Endpoint | Source Method | Description |
| :--- | :--- | :--- | :--- | :--- |
| **Auth** | `GET` | `/rest/api/3/myself` | [`testConnection()`](../src/services/jira/jiraClient.ts) | Verifies credentials and retrieves authenticated bot profile |
| **Projects** | `GET` | `/rest/api/3/project/search` | [`getAllProjects()`](../src/services/jira/jiraClient.ts) | Pages through every browsable project (`startAt`, up to 100 pages, then `truncated`); a 404/405 on the first page falls back to the unpaged `/rest/api/3/project` (Data Center). Cached for 60 s per client |
| **Projects** | `GET` | `/rest/api/3/project/{key}` | [`getProjectFieldsAndStatuses()`](../src/services/jira/jiraClient.ts) | Fetches project configuration and issue types |
| **Statuses** | `GET` | `/rest/api/3/project/{key}/statuses` | [`getProjectFieldsAndStatuses()`](../src/services/jira/jiraClient.ts) | Fetches valid workflow statuses for the project |
| **Fields** | `GET` | `/rest/api/3/field` | [`getProjectFieldsAndStatuses()`](../src/services/jira/jiraClient.ts) | Lists system and custom fields available in Jira instance |
| **Issues** | `GET` | `/rest/api/3/issue/{key}` | [`getIssue()`](../src/services/jira/jiraClient.ts) | Retrieves full issue details with expanded schema and rendered fields |
| **Issues** | `POST` | `/rest/api/3/issue` | [`createIssue()`](../src/services/jira/jiraClient.ts) | Creates a standard issue or subtask |
| **Issues** | `PUT` | `/rest/api/3/issue/{key}` | [`updateIssue()`](../src/services/jira/jiraClient.ts) | Updates fields and/or ADF description |
| **Transitions** | `GET` | `/rest/api/3/issue/{key}/transitions` | [`getTransitions()`](../src/services/jira/jiraClient.ts) | Retrieves available workflow transitions for an issue; with `expand=transitions.fields` (option `expandFields`) also each transition's screen fields |
| **Transitions** | `POST` | `/rest/api/3/issue/{key}/transitions` | [`transitionIssueToStatus()`](../src/services/jira/jiraClient.ts), [`transitionIssue()`](../src/services/jira/jiraClient.ts) | Executes a state transition, by destination status name or by transition id with screen fields |
| **Remote Links**| `POST` | `/rest/api/3/issue/{key}/remotelink` | [`createRemoteLink()`](../src/services/jira/jiraClient.ts) | Registers an external clickable link to Freshworks ticket |
| **Search** | `POST` | `/rest/api/3/search/jql` (fallback `/rest/api/3/search`) | [`searchIssues()`](../src/services/jira/jiraClient.ts) | Executes cursor-based Cloud search (`nextPageToken`), falling back to offsets on HTTP 404/405 |
| **Search** | `POST` | `/rest/api/3/search/approximate-count` | `countIssues()` | Estimates Cloud totals; falls back to legacy search with `maxResults=0`; fallback errors propagate to the caller |
| **JQL** | `POST` | `/rest/api/3/jql/match` | `matchesIssueJql()`, `matchIssueJqls()` | Evaluates configured Jira issue qualification on the provider; the routing check sends up to 10 queries in one request, the most Jira Cloud takes |
| **Fields** | `GET` | `/rest/api/3/issue/createmeta/{projectKey}/issuetypes/{issueTypeId}` | [`getCreateMetaFields()`](../src/services/jira/jiraClient.ts) | Lists create-screen fields of one issue type with schema and `allowedValues` (paged, at most 20 pages of 200). Used by Auto-map, editor warnings and value suggestions, and to shape Freshworks → Jira create fields in the sync and rule preview |
| **Fields** | `GET` | `/rest/api/3/issue/{key}/editmeta` | `getEditMeta()` | Fetches editable fields with a five-minute cache (up to 200 issues) on the client, which the engine reuses until that connection's credentials change |
| **Users** | `GET` | `/rest/api/3/user/assignable/search` | [`getAssignableUsers()`](../src/services/jira/jiraClient.ts) | Lists users assignable to a specific project; returns `[]` only on 403/404, other errors propagate |
| **Comments** | `GET` | `/rest/api/3/issue/{key}/comment` | [`getComments()`](../src/services/jira/jiraClient.ts) | Retrieves all comments on an issue |
| **Comments** | `GET` | `/rest/api/3/issue/{key}/comment/{id}` | [`getComment()`](../src/services/jira/jiraClient.ts) | Reads one comment that is missing from the listing, before its copy is marked as deleted; `null` on 404, other errors propagate |
| **Issue history** | `GET` | `/rest/api/3/issue/{key}/changelog` | [`countDeletedComments()`](../src/services/jira/jiraClient.ts) | Counts the comments deleted from the issue since ten minutes before the pair's first recorded comment (a change of the field `comment` to nothing), all pages; read only when a copied comment is missing from the listing |
| **Comments** | `POST` | `/rest/api/3/issue/{key}/comment` | [`addComment()`](../src/services/jira/jiraClient.ts) | Adds public or internal comment in ADF format |
| **Attachments** | `POST` | `/rest/api/3/issue/{key}/attachments` | [`addAttachment()`](../src/services/jira/jiraClient.ts) | Uploads binary attachment via multipart form-data |
| **Attachments** | `GET` | Content URL | [`downloadAttachment()`](../src/services/jira/jiraClient.ts) | Downloads binary attachment payload as an `ArrayBuffer` |
| **Permissions** | `GET` | `/rest/api/3/mypermissions?projectKey=…&permissions=BROWSE_PROJECTS` | [`canBrowseProject()`](../src/services/jira/jiraClient.ts) | Asks whether the account may browse the project, before a deletion policy treats a 404 issue as deleted; `false` also on 404 |

The connection diagnostics (`diagnosticRead()`, `diagnosticSearch()`; [`POST /api/connections/:id/diagnostics`](api-reference.md#post-apiconnectionsiddiagnostics)) read `myself`, `project`, `project/search`, `search/jql`, `project/{key}/statuses`, `field`, `priority`, `createmeta`, `user/assignable/search` and `GET /rest/api/3/mypermissions?projectKey=…&permissions=…`, one request each, ended after 10 seconds without data, at the 60-second deadline of the run or at 5 MiB.

The settings check ([`POST /api/integrations/:id/metadata-check`](api-reference.md#post-apiintegrationsidmetadata-check)) also reads through `diagnosticRead()`: `myself`, the rule's project and its statuses, `field`, the create screen fields (options, and the priorities the project offers), `priority` and `user/bulk`, only those the rule needs after `myself`.

---

Jira answers 404 for a deleted issue or comment, and also for one the account may not see. What the engine does with that before it acts on a deletion is in [Sync Engine §20](sync-engine.md#20-deleted-records-and-comments).

### Issue CRUD & State Transitions

When creating issues, subtasks, or updates:
1. **Creation Payload**:
   ```json
   {
     "fields": {
       "project": { "key": "DEMO" },
       "issuetype": { "name": "Incident" },
       "summary": "Database connectivity loss",
       "description": { "type": "doc", "version": 1, "content": [...] },
       "priority": { "name": "High" },
       "assignee": { "accountId": "5b10ac8d82e05b22cc7d4ef5" },
       "customfield_10050": "132442"
     }
   }
   ```
2. **Subtask Linking**: When creating a child task, Jira requires `fields.parent: { key: parentKey }`.
3. **Workflow Transitions**: Jira does not allow setting statuses directly via update requests. [`transitionIssueToStatus()`](../src/services/jira/jiraClient.ts) performs a two-step transition:
   - Fetches available transitions via `GET /rest/api/3/issue/{key}/transitions`.
   - Matches target status name against `t.to.name` or `t.name`.
   - Posts `POST /rest/api/3/issue/{key}/transitions` with `{ transition: { id: target.id } }`.

   This is used whenever the rule has no transition fields or path for the status, and always for sub-tasks. With [`jiraTransitionFields` or `jiraTransitionPaths`](configuration.md#352-jira-transition-fields-jiratransitionfields), [`transitionJiraIssue`](../src/services/sync/jiraTransitions.ts) instead:
   - Reads the issue once (`GET /rest/api/3/issue/{key}`) for its status and field values.
   - Fetches `GET /rest/api/3/issue/{key}/transitions?expand=transitions.fields` (the `expand` only when field rows apply). Each transition then lists its screen fields:
     ```json
     { "id": "111", "name": "Resolve", "to": { "name": "Completed", "statusCategory": { "key": "done" } }, "hasScreen": true,
       "fields": { "resolution": { "required": true, "schema": { "type": "resolution", "system": "resolution" },
                                   "allowedValues": [{ "id": "10005", "name": "As Design" }] } } }
     ```
   - Picks one of the transitions into the status, shapes the configured values by each field's `schema` and `allowedValues`, and posts them with it via [`transitionIssue()`](../src/services/jira/jiraClient.ts) (the `fields` key is omitted when nothing is sent):
     ```json
     { "transition": { "id": "111" }, "fields": { "resolution": { "id": "10005" } } }
     ```
   - Without a direct transition, walks the rule's intermediate statuses: one `GET …/transitions` and one `POST …/transitions` per step, at most three steps, re-reading the issue only when a later screen has a configured field. See [Sync Engine §5](sync-engine.md#5-status-mapping).

---

### Remote Issue Links (Clickable Linkage)

To provide direct visibility in the Jira sidebar, [`createRemoteLink()`](../src/services/jira/jiraClient.ts) registers a clickable hyperlink with Freshworks branding:

```json
{
  "globalId": "freshworks:https://mycompany.freshservice.com/helpdesk/tickets/132442",
  "application": {
    "type": "com.freshworks.freshservice",
    "name": "Freshworks Ticket"
  },
  "object": {
    "url": "https://mycompany.freshservice.com/helpdesk/tickets/132442",
    "title": "Freshworks Ticket #132442",
    "summary": "Status: 2",
    "icon": {
      "url16x16": "https://freshservice.com/favicon.ico",
      "title": "Freshworks"
    }
  }
}
```

The example is a Freshservice pair. For a Freshdesk connection `application.type` is `com.freshworks.freshdesk`, the icon is
`https://freshdesk.com/favicon.ico` and the URL is `/a/tickets/<id>` ([`getRemoteLinkBranding()`](../src/services/freshservice/freshClient.ts)).
The `globalId` is built from the URL on both, so a repeated write updates the link instead of adding one.

---

### Jira Comments & Attachments Transfer

- **Public vs. Internal Comments**:
  Jira Cloud Service Management marks private comments via an entity property:
  ```json
  {
    "body": { ...ADF... },
    "properties": [
      {
        "key": "sd.public.comment",
        "value": { "internal": true }
      }
    ]
  }
  ```
- **Attachment Upload Protocol**:
  Jira attachments require `multipart/form-data` and an explicit security header to prevent CSRF:
  ```typescript
  const form = new FormData();
  form.append('file', buffer, { filename });

  await this.client.post(`/rest/api/3/issue/${key}/attachments`, form, {
    headers: {
      ...form.getHeaders(),
      'X-Atlassian-Token': 'no-check'
    }
  });
  ```

---

## 2. Freshworks REST API v2 Integration

The Freshworks client ([`FreshClient`](../src/services/freshservice/freshClient.ts)) manages integration with Freshservice IT Service Management and Freshdesk Customer Support platforms.

### Multi-Platform Support (Freshservice vs Freshdesk)

The client supports both products using the shared Freshworks REST API v2 architecture:
- **Freshservice**: Domain structured as `https://<company>.freshservice.com`
- **Freshdesk**: Domain structured as `https://<company>.freshdesk.com`
- **Tasks and departments**: ticket tasks (`/api/v2/tickets/{id}/tasks`) and departments exist in Freshservice only. The client never calls the task endpoints on Freshdesk (it throws a `400` first), and a Freshdesk connection requests no department metadata.
- **Workspaces**: Freshservice only (`/api/v2/workspaces`). The client sends `workspace_id=<id>` for a rule that names a workspace, and in the recovery scan and the create of a rule that maps a field into `workspace_id`. It never adds a workspace on a Freshdesk connection, where only a field mapping into `workspace_id` sends one (rejected, [Project Pitfalls §43](project-pitfalls.md)). Without it Freshservice answers for the primary workspace; `workspace_id=0` ("all workspaces" in the provider reference) is never sent. Checked live on the sandbox on 2026-12-17 with one workspace (IT, id 2, 7 tickets) and on 2026-12-18 after two more were added (HR 3, General 4), see [Project Pitfalls §45](project-pitfalls.md):
  - `GET /api/v2/tickets` without `workspace_id` lists the primary workspace only. With one workspace it gave 7 tickets without the parameter and with `workspace_id=2`, and HTTP 200 with an empty list with `workspace_id=0`; with three, `workspace_id=0` gave the sync agent 12 tickets, by count those of IT and HR (where it has a role) and none of General's (where it had none); once it had a role in General, 16, the tickets of all three. An unknown workspace, or one in which the agent has no role, answers HTTP 403 `access_denied`, never an empty list; so does `ticket_form_fields` there.
  - `GET /api/v2/tickets/filter?query=...&workspace_id=N` answered HTTP 400 `invalid_field` with one workspace, although the reference documents the parameter, and 200 with HR tickets only with three (a ticket created seconds before was not yet in it). `"(<query>) AND workspace_id:N"` inside the query worked on both, and an unknown workspace there is HTTP 400. Without either the filter lists the primary workspace only.
  - `GET /api/v2/ticket_form_fields?workspace_id=0` returns only the global fields; `=2` returns the workspace's custom fields too, as the call without the parameter does. Custom fields and ticket types belong to a workspace (IT: Incident, Service Request, Major Incident; HR: Case; General: Request), and a new workspace has only the global fields; without the parameter the ticket types of all three workspaces are listed, plus `Query` and `Issue`, which none of them lists. Statuses were the same in all three.
  - `GET /api/v2/groups?workspace_id=N` lists that workspace's own groups, for an agent that may list groups; `GET /api/v2/workspaces` accepts `page` and `per_page`, works for an agent who is not an administrator and lists every workspace of the account, also those in which the agent has no role.
  - `PUT /api/v2/tickets/{id}` with another `workspace_id` answers HTTP 400 (`Use the Move action instead`); `PUT /api/v2/tickets/{id}/move_workspace` moves the ticket and changes its `updated_at`.
  - The reference says that agents and departments are defined per account and that on Freshservice for MSPs a workspace is a client.
- **Companies and products**: a ticket has `company_id` and `product_id` on Freshdesk only. Checked live on 2026-12-17 (Enterprise plan):
  - Every ticket in a listing and in a single read has both keys; `company_id` is `null` when the requester has no company.
  - The ticket listing filters by `company_id` (an unknown id gives HTTP 400) and rejects `product_id`; `/api/v2/search/tickets` rejects both.
  - A create or update with `company_id` gives HTTP 400 `The requester does not belong to the specified company` unless the requester belongs to it. Without it the ticket gets the requester's company. A ticket created from Jira is raised by the service agent unless the rule maps a requester, so the client never sends the company of a rule.
  - A create accepts `product_id`; without it the ticket gets the default product.
  - `GET /api/v2/products` answers 403 to an agent who is not an administrator, so the products are read from the choices of the `product` ticket field, which every agent can read.
- **Ticket URL Resolution**:
  ```typescript
  getTicketUrl(ticketId: number): string {
    return this.config.platform === 'freshdesk'
      ? `${this.baseUrl}/a/tickets/${ticketId}`
      : `${this.baseUrl}/helpdesk/tickets/${ticketId}`;
  }
  ```

### Freshworks Authentication Method

Freshworks uses HTTP Basic Authentication where the **API Key** serves as the username and `X` is provided as the dummy password. The key, domain and platform come from the Freshworks [connection](configuration.md#22-freshworks-connection-type-fresh) of the integration, with one client per connection (Freshservice and Freshdesk accounts can be used side by side):

- **Header Format**: `Authorization: Basic base64(apiKey + ":X")`
- **Code Implementation**:
  ```typescript
  const authHeader = `Basic ${Buffer.from(`${config.apiKey}:X`).toString('base64')}`;
  ```

---

### Freshworks API Endpoint Reference

| Category | HTTP Method | Endpoint | Source Method | Description |
| :--- | :--- | :--- | :--- | :--- |
| **Metadata** | `GET` | `/api/v2/ticket_form_fields` (Freshservice) or `/api/v2/ticket_fields` (Freshdesk) | [`getTicketFields()`](../src/services/freshservice/freshClient.ts) | Lists all ticket schema fields, choices, and custom field keys (on Freshservice with `workspace_id` when a rule names a workspace: the global fields and those of that workspace); empty on 403 (or 403/404 from the 404 fallback), other errors propagate. The `status` field's choices (Freshservice `[{ id, value }]`, Freshdesk `{ "<code>": [agentLabel, customerLabel] }`) give the account's statuses, custom ones included |
| **Metadata** | `GET` | `/api/v2/agents` | [`getAgents()`](../src/services/freshservice/freshClient.ts) | Lists agents for `GET /api/fresh/metadata`; paged (see [Pagination](#connection-checks-pagination--query-fallbacks)); empty only on 403/404, other errors propagate |
| **Metadata** | `GET` | `/api/v2/departments`| [`getDepartments()`](../src/services/freshservice/freshClient.ts) | Lists departments for ticket routing (Freshservice only); paged (see [Pagination](#connection-checks-pagination--query-fallbacks)); empty only on 403/404, other errors propagate |
| **Metadata** | `GET` | `/api/v2/companies`| [`getCompanies()`](../src/services/freshservice/freshClient.ts) | Lists companies for ticket routing (Freshdesk only); paged (see [Pagination](#connection-checks-pagination--query-fallbacks)); empty only on 403/404, other errors propagate |
| **Metadata** | `GET` | `/api/v2/workspaces`| [`getWorkspaces()`](../src/services/freshservice/freshClient.ts) | Lists the workspaces of a Freshservice account (`[]` on Freshdesk without a request) for the rule editor's workspace select; paged (see [Pagination](#connection-checks-pagination--query-fallbacks)); empty only on 403/404, other errors propagate |
| **Metadata** | `GET` | `/api/v2/groups` | [`getGroups()`](../src/services/freshservice/freshClient.ts) | Lists agent groups for team routing, with `workspace_id` for a Freshservice rule that names a workspace; paged (see [Pagination](#connection-checks-pagination--query-fallbacks)); empty only on 403/404, other errors propagate |
| **Users** | `GET` | `/api/v2/agents` | [`findAgentByEmail()`](../src/services/freshservice/freshClient.ts) | Finds an agent by `email` (both platforms); the id is used as `responder_id` |
| **Tickets** | `GET` | `/api/v2/tickets/{id}` | [`getTicket()`](../src/services/freshservice/freshClient.ts) | Retrieves ticket with `include=tags` on Freshservice, which omits `tags` without it, so `tags` trigger filters would never match, and without `include` on Freshdesk, which returns `tags` by default. `conversations` is not requested: it costs one more API credit per read, returns only the first ten, and `getConversations()` reads them all |
| **Tickets** | `POST` | `/api/v2/tickets` | [`createTicket()`](../src/services/freshservice/freshClient.ts) | Creates a ticket with status, priority, responder, custom fields |
| **Tickets** | `PUT` | `/api/v2/tickets/{id}` | [`updateTicket()`](../src/services/freshservice/freshClient.ts) | Updates ticket properties and custom field values. The answer of Freshservice leaves out `impact` and `urgency`, also when the request wrote them (seen 2026-12-30); so does the answer of a `POST`, and only a `GET` returns them ([Project Pitfalls §1](project-pitfalls.md#1-echo-loops-baselines-must-come-from-what-the-provider-stored)). A ticket created without them gets `1` (Low), and `null` sets them back to `1`. On that account a write of `impact` or `urgency` also recalculated `priority` |
| **Tickets** | `GET` | `/api/v2/tickets` | [`filterTickets()`](../src/services/freshservice/freshClient.ts) | Lists tickets with pagination, with `workspace_id` for a Freshservice rule that names a workspace (a custom expression gets `AND workspace_id:N` inside the query instead) (unfiltered listing `per_page=100`, on Freshdesk at most 300 pages = 30,000 tickets; company listing (Freshdesk) `per_page=100` with the same limit; historical migration lists these two on Freshdesk by update time instead, without that limit; the result carries `pageSize` so a caller knows a short page from a full one); custom expressions, and `department_id:N` on Freshservice, use Freshservice `/api/v2/tickets/filter` or Freshdesk `/api/v2/search/tickets` |
| **Notes** | `POST` | `/api/v2/tickets/{id}/notes` | [`addNote()`](../src/services/freshservice/freshClient.ts) | Adds public or private note (`private: true/false`) |
| **Notes** | `POST` | `/api/v2/tickets/{id}/notes` | [`addAttachmentAsNote()`](../src/services/freshservice/freshClient.ts) | Uploads file attachment as a private note via multipart form-data |
| **Conversations**| `GET`| `/api/v2/tickets/{id}/conversations` | [`getConversations()`](../src/services/freshservice/freshClient.ts) | Fetches conversation stream (replies and notes); fails if more than 100 pages (3000 conversations) are returned |
| **Conversations**| `PUT`| `/api/v2/conversations/{id}` | [`updateNote()`](../src/services/freshservice/freshClient.ts) | Replaces a note body (JSON `{ body }`). With files it is sent as multipart form-data (`body`, `attachments[]`), which appends them to the note; used on both platforms (verified live on Freshdesk and Freshservice, 2026-11-26) |
| **Tasks** | `POST` | `/api/v2/tickets/{id}/tasks` | [`createTask()`](../src/services/freshservice/freshClient.ts) | Creates a child task inside a ticket (Freshservice only; refused before the request on Freshdesk) |
| **Tasks** | `PUT` | `/api/v2/tickets/{id}/tasks/{taskId}` | [`updateTask()`](../src/services/freshservice/freshClient.ts) | Updates task status or title (Freshservice only) |
| **Tasks** | `GET` | `/api/v2/tickets/{id}/tasks` | [`getTasks()`](../src/services/freshservice/freshClient.ts) | Retrieves all child tasks linked to a ticket (Freshservice only) |

The connection diagnostics (`diagnosticRead()`) read `agents/me`, one ticket, its conversations, the ticket filter or search with `status:2`, the ticket fields and one entry of each catalogue, one request each, ended after 10 seconds without data, at the 60-second deadline of the run or at 5 MiB.

The settings check reads through the same method: the ticket form fields (the other path on a 404) and, as the rule needs them, the pages of `agents`, `groups`, `companies` (Freshdesk), `departments` and `workspaces` (Freshservice).

---

A deleted ticket stays in the trash for a while: per the Freshworks API documentation, `GET /api/v2/tickets/{id}` then answers with `deleted: true`, and an update of it is refused with HTTP 405. For a linked ticket the engine treats `deleted: true` as a 404 ([Sync Engine §20](sync-engine.md#marking-a-pair)).

### Incremental Polling Discovery

`getUpdatedTickets(updatedSince, page)` calls `/api/v2/tickets` with `updated_since`, `page`, `per_page` and `order_type=asc`. Freshdesk always gets `order_by`, `updated_at` by default; Freshservice gets `order_by=updated_at` only when asked, because its reference does not name it. Polling asks for `orderBy: 'updated_at'` and `perPage: 100` ([Scheduled Synchronization](polling.md#discovery-and-delivery)); link reconcile and the creation-marker scans keep 30 per page and their orders. Historical migration on Freshdesk asks for `orderBy: 'updated_at'`, `perPage: 100` and, for a company, `companyId` (`company_id=<id>`). `{ orderBy: 'created_at' }`, used only by the marker search of a creation reject, sends `order_by=created_at` on Freshdesk and no `order_by` on Freshservice. Its `workspaceId` option adds `workspace_id=<id>` on Freshservice (never on Freshdesk, never `0`); discovery, the Freshworks pass of link reconcile and both creation-marker scans pass the rule's workspace, and the automatic recovery scan the workspace the ticket would be created in. It validates the wrapped Freshservice or array Freshdesk response and propagates errors without an unfiltered fallback. Its `includeDescription` option, used by both creation-marker scans, sends `include=description` on Freshdesk, whose listing otherwise has no `description` (accounts created after 2018-11-30); per its reference that is two more API credits per page, whatever the number of tickets. On Freshservice it sends nothing: the listing has the description, and the reference names no such `include` value. Automatic polling uses this method. The run of a Freshdesk migration without a query or with `company_id:N` uses it too; every other migration, and every dry run, uses `filterTickets()` as described below.

### Connection Checks, Pagination & Query Fallbacks

`testConnection()` first tries `/api/v2/agents/me`. HTTP 401/403 stops immediately; otherwise it tries the platform-specific field endpoint, the alternate field endpoint on 404, then a one-ticket listing if both field endpoints return 404. An agent ID can be inferred only when the profile endpoint returns one; otherwise configure `serviceAgentId` explicitly for bot filtering. The Freshservice reference does not list `/api/v2/agents/me`, but it answered 200 with the agent's ID there (checked live 2026-12-16).

Jira comments and Freshworks conversations are paginated. Freshworks `filterTickets()` lists 100 tickets per page for an empty query and for a Freshdesk company query (`company_id:N`; on Freshdesk at most 30,000 tickets), both with `updated_since=1970-01-01T00:00:00Z`. Historical migration on Freshdesk does not use these two listings: it reads them with `getUpdatedTickets()` by update time, moving `updated_since` forward, so the 30,000 limit does not apply to it (dry run still counts through `filterTickets()`). Other strings are passed to the selected provider's filter endpoint, 30 per page (for a Freshservice rule with a workspace as `"(<query>) AND workspace_id:<id>"`, after the quotes around the query are removed, because the filter endpoint refuses `workspace_id` as a URL parameter); HTTP errors propagate without an unfiltered fallback. Freshdesk searches exceeding 300 tickets and listings exceeding 300 pages fail instead of silently truncating. The client does not parse `updated_since=...` into a listing query parameter. A department query (`department_id:N`) goes to the Freshservice filter endpoint, because the ticket listing rejects a `department_id` parameter with HTTP 400; on Freshdesk, which has no departments, it is refused before the request ([Historical Migration](migration.md)). Provider archive, indexing, and access restrictions still apply.

Freshworks agents, departments, groups, companies and workspaces are read with `page`/`per_page=100` while the `Link` header names a next page or the page was full, until an empty page, at most 50 pages each, and Jira projects with `/rest/api/3/project/search` by `startAt` until `isLast`, at most 100 pages. A list that stops at its cap is returned with `truncated: true` instead of failing, each client keeps the lists for 60 seconds after a read finishes, and no page is sent to a site paused for its rate limit ([Project Pitfalls §33](project-pitfalls.md)).

### Task Synchronization (Child Tasks)

Freshservice child tasks map directly to Jira subtasks.
- **Task Payload**:
  ```json
  {
    "title": "[DEMO-105] Provision staging database",
    "status": 1,
    "description": "Created from Jira subtask DEMO-105"
  }
  ```
- **Task Status Values**:
  - `1`: Open
  - `2`: In Progress
  - `3`: Completed

---

## 3. ADF (Atlassian Document Format) Conversion

Jira Cloud API v3 exclusively uses **Atlassian Document Format (ADF)** JSON structures for descriptions and comments, whereas Freshworks uses standard **HTML**.

The converter ([`adfHelper.ts`](../src/services/jira/adfHelper.ts)) provides bidirectional translation:

```mermaid
flowchart LR
    JiraADF[Jira Cloud ADF JSON]
    FreshHTML[Freshworks Rich HTML]
    Plain[Plain Text]

    JiraADF -->|adfToHtml()| FreshHTML
    JiraADF -->|adfToText()| Plain
    Plain -->|textToAdf()| JiraADF
    FreshHTML -->|htmlToAdf()| JiraADF
```

---

### ADF → HTML Translation (`adfToHtml`)

- **Source Code**: [`adfHelper.ts`](../src/services/jira/adfHelper.ts)
- Recursively traverses ADF tree nodes and marks.
- Text marks are transformed into semantic HTML tags:
  ```typescript
  if (node.type === 'text') {
    let text = escapeHtml(node.text || '');
    if (node.marks) {
      for (const mark of node.marks) {
        if (mark.type === 'strong') text = `<strong>${text}</strong>`;
        else if (mark.type === 'em') text = `<em>${text}</em>`;
        else if (mark.type === 'code') text = `<code>${text}</code>`;
        else if (mark.type === 'strike') text = `<del>${text}</del>`;
        else if (mark.type === 'link' && mark.attrs?.href) {
          text = `<a href="${escapeHtml(mark.attrs.href)}">${text}</a>`;
        }
      }
    }
    return text;
  }
  ```
- Structural nodes:
  - `paragraph` → `<p>...</p>` (or `<p><br/></p>` if empty)
  - `heading` → `<h{level}>...</h{level}>` (defaults to `<h2>`)
  - `bulletList` → `<ul>...</ul>`
  - `orderedList` → `<ol>...</ol>`
  - `listItem` → `<li>...</li>`
  - `codeBlock` → `<pre><code>...</code></pre>`
  - `blockquote` → `<blockquote>...</blockquote>`
  - `hardBreak` → `<br/>`
  - `table` / `tableRow` / `tableCell` / `tableHeader` → HTML tables, retaining row/column spans
  - `rule` → `<hr/>`
  - `mediaSingle` / `media` → `<p><em>[Image: {alt or id or attached}]</em></p>` (bare `media` → `<em>…</em>`)

---

### ADF → Plain Text Translation (`adfToText`)

- **Source Code**: [`adfHelper.ts`](../src/services/jira/adfHelper.ts)
- Extracts raw textual content while preserving line breaks for paragraphs, headings, and list items.
- Media nodes are formatted as inline tokens: `[Image: att-9988]`.

---

### HTML → ADF Translation (`htmlToAdf`)

- Descriptions on issue creation and updates use `descriptionToAdf`: HTML is parsed with `htmlparser2`, while plain text uses `textToAdf`.
- Preserves paragraphs, line breaks, headings, nested lists, ordered-list starts, blockquotes, code blocks, tables, links, bold, italic, underline and strikethrough. Basic inline CSS for bold/italic/underline/strikethrough is also recognized.
- Decodes HTML entities once. Script/style content is omitted; unsupported inline wrappers retain their text. Other CSS/layout and provider-specific nodes are not reproduced exactly.
- `normalizeDescription` compares the supported document structure rather than raw tag serialization, sorting marks and merging equivalent text runs. Image identity uses `data-id` when supplied, otherwise its URL without known signing/token query parameters; other query parameters remain significant. This normalization is for change detection and does not rewrite the stored source HTML.
- Freshworks `description` is HTML; `description_text` is a fallback when HTML is absent. Inline-image transfer uses the transformed HTML so it does not overwrite text formatting. In descriptions, images remain attachment placeholders rather than native Jira media nodes. In Freshworks note → Jira comment sync, top-level placeholders of transferred images are replaced by `mediaSingle`/`media` nodes (see [Sync Engine § Comments](sync-engine.md)).
- API contracts: [Freshservice v2 ticket properties](https://api.freshservice.com/v2/#tickets) and [Jira v3 issue descriptions](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/).

### Text → ADF Translation (`textToAdf`)

- **Source Code**: [`adfHelper.ts`](../src/services/jira/adfHelper.ts)
- Parses multi-line text strings and constructs a compliant version 1 ADF document tree:
  ```json
  {
    "type": "doc",
    "version": 1,
    "content": [
      {
        "type": "paragraph",
        "content": [{ "type": "text", "text": "First line of text" }]
      },
      {
        "type": "paragraph",
        "content": []
      }
    ]
  }
  ```

---

## 4. Alert Channels & Notification Subsystem

The notification service ([`AlertService`](../src/services/notifications/alertService.ts)) dispatches automated alerts to all matching enabled saved destinations upon synchronization errors or queue failures. Each destination has independent filtering, routing, deduplication, and rate limits; one failed delivery cannot block another destination. Routing limits a destination to the failures of selected sync rules and decides whether it receives system alerts (see **Routing** under [2-Minute Deduplication Rate Limiting](#2-minute-deduplication-rate-limiting)). Manage individual records on **Notifications** or through `/api/notifications`. Sending an alert never fails its caller: when the saved destinations cannot be read (encrypted while `SETTINGS_ENCRYPTION_KEY` is not set, or not valid), `sendFailureAlert` logs the reason once, sends nothing and returns `false`, and health and the Inbox report it (see [Configuration](configuration.md#23-alert--notification-configuration-notification_config)).

```mermaid
flowchart TD
    Err[Sync Error Occurred] --> Route{Destination routed to this alert?}
    Route -- No --> Skip[Not sent to this destination]
    Route -- Yes --> Limit{Within 2-minute dedupe window?}
    Limit -- Yes --> Suppress[Suppress repeated alert]
    Limit -- No --> CheckChan{Notification Channel?}

    CheckChan -- SLACK --> SlackMsg[Format Slack Attachment Card & POST]
    CheckChan -- TEAMS --> TeamsMsg[Format O365 MessageCard & POST]
    CheckChan -- TEAMS_WORKFLOW --> TeamsWf[Format Adaptive Card & POST]
    CheckChan -- OPSGENIE --> OpsMsg[Format Opsgenie alert & POST with GenieKey]
    CheckChan -- DISCORD --> DiscordMsg[Format Discord Embed & POST]
    CheckChan -- GENERIC_WEBHOOK --> GenMsg[Format PagerDuty/Opsgenie JSON & POST]
```

### Supported Channels & Payload Specifications

#### 1. Slack Connector (`SLACK`)
Formats rich card attachments using Slack Incoming Webhook specifications:
```json
{
  "text": "🚨 *Jira ⟷ Freshworks Sync Error: Jira DEMO-102 Sync Failure*",
  "attachments": [
    {
      "color": "#ef4444",
      "title": "Jira DEMO-102 Sync Failure",
      "text": "Failed to synchronize Jira issue DEMO-102 to Freshworks.",
      "fields": [
        { "title": "Entity", "value": "DEMO-102", "short": true },
        { "title": "Source", "value": "POLLING", "short": true },
        { "title": "Error", "value": "```Ticket fields validation failed: Department not found```", "short": false }
      ],
      "footer": "Jira ⟷ Freshworks Sync Engine",
      "ts": 1730818800
    }
  ]
}
```

#### 2. Microsoft Teams Connector (`TEAMS`, legacy)
Deprecated: Microsoft is retiring Office 365 Connectors. The channel keeps working unchanged, the dashboard labels it deprecated and shows a "Deprecated" badge with a hint to switch to Microsoft Teams (Workflows) on saved destinations. There is no automatic migration, because a connector URL does not work as a workflow URL. Uses the Office 365 Connector `MessageCard` specification:
```json
{
  "@type": "MessageCard",
  "@context": "https://schema.org/extensions",
  "themeColor": "EF4444",
  "title": "🚨 Jira DEMO-102 Sync Failure",
  "summary": "Jira DEMO-102 Sync Failure",
  "sections": [
    {
      "activityTitle": "Jira ⟷ Freshworks Sync Failure",
      "activitySubtitle": "2026-11-05T14:30:00.000Z",
      "facts": [
        { "name": "Entity", "value": "DEMO-102" },
        { "name": "Source", "value": "POLLING" },
        { "name": "Error", "value": "Ticket fields validation failed: Department not found" }
      ],
      "text": "Failed to synchronize Jira issue DEMO-102 to Freshworks."
    }
  ]
}
```

#### 3. Generic Webhook (`GENERIC_WEBHOOK`)
Standard JSON format designed for ingestion by **PagerDuty**, **Opsgenie**, **Datadog**, or custom automation webhooks:
```json
{
  "event": "sync_failure",
  "title": "Jira DEMO-102 Sync Failure",
  "message": "Failed to synchronize Jira issue DEMO-102 to Freshworks.",
  "entityKey": "DEMO-102",
  "triggerSource": "POLLING",
  "error": "Ticket fields validation failed: Department not found",
  "timestamp": "2026-11-05T14:30:00.000Z"
}
```

**Request signature.** A destination with a signing secret (`signingSecret`: 16 to 256 printable ASCII characters without spaces) signs every request, the failure alert and the test alert alike. Without a secret the request is unchanged and has no extra headers. A signed request carries these headers:

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `X-SyncHub-Timestamp` | Unix time of the request in seconds, as a decimal number |
| `X-SyncHub-Signature` | `sha256=` followed by the lowercase hex HMAC-SHA256, keyed with the secret, of `<X-SyncHub-Timestamp>.<raw request body>` |

The body is serialised once and signed exactly as it is sent, so the receiver computes the HMAC over the raw body bytes it received, not over JSON it parsed and serialised again. To verify a request: read the raw body, recompute the HMAC-SHA256 over the timestamp header, a dot and the raw body, compare the result in constant time with the hex after `sha256=`, and reject a timestamp older than about 5 minutes, so that a captured request cannot be replayed later. A receiver that does not verify can ignore the two headers. The secret is stored with the destination (encrypted at rest when `SETTINGS_ENCRYPTION_KEY` is set) and is never returned by the API.

Verification in Node.js:

```javascript
import { createHmac, timingSafeEqual } from 'node:crypto';

// rawBody: the request body as a Buffer, exactly as received (before any JSON parsing).
function isValidSyncHubRequest(secret, headers, rawBody) {
  const timestamp = String(headers['x-synchub-timestamp'] ?? '');
  const signature = Buffer.from(String(headers['x-synchub-signature'] ?? ''));
  // Replay protection: accept only a timestamp within 5 minutes of this server's clock.
  if (!/^\d+$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const hmac = createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex');
  const expected = Buffer.from(`sha256=${hmac}`);
  // timingSafeEqual throws on buffers of different lengths, so compare the lengths first.
  return signature.length === expected.length && timingSafeEqual(signature, expected);
}
```

#### 4. Discord (`DISCORD`)
Configure a Discord incoming webhook URL on the dashboard's **Notifications** page. Failure alerts use a red embed; test alerts use a green verification embed. Both disable mentions and request delivery confirmation with `wait=true`, preserving other URL parameters such as `thread_id`.

```json
{
  "allowed_mentions": { "parse": [] },
  "embeds": [{
    "title": "Jira DEMO-102 Sync Failure",
    "description": "Failed to synchronize Jira issue DEMO-102 to Freshworks.",
    "color": 15680580,
    "fields": [
      { "name": "Entity", "value": "DEMO-102", "inline": true },
      { "name": "Source", "value": "POLLING", "inline": true },
      { "name": "Error", "value": "Ticket fields validation failed: Department not found" }
    ],
    "timestamp": "2026-11-05T14:30:00.000Z"
  }]
}
```

The formatter caps titles at 256 characters, descriptions at 3000, entity/source values at 256, and errors at 1024 (the shared sanitizer currently caps errors at 1000). This keeps the combined embed text below Discord's 6000-character limit. See the official [Execute Webhook](https://docs.discord.com/developers/resources/webhook#execute-webhook) and [Embed Limits](https://docs.discord.com/developers/resources/message#embed-limits) documentation.

#### 5. Microsoft Teams Workflows (`TEAMS_WORKFLOW`)
Create the URL in Teams with the "Send webhook alerts to a channel" workflow (Power Automate). The payload is a `message` carrying one Adaptive Card (v1.4) attachment: a bold red (`Attention`) title, the message, a FactSet (Entity, Source, Time) and the error in a monospace block. Message and error are clipped to 3000 characters each to stay below Teams' 28 KB limit. The test alert uses a green (`Good`) title "✅ Jira ⟷ Freshworks Sync Hub: Test Alert".

```json
{
  "type": "message",
  "attachments": [{
    "contentType": "application/vnd.microsoft.card.adaptive",
    "contentUrl": null,
    "content": {
      "$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
      "type": "AdaptiveCard",
      "version": "1.4",
      "body": [
        { "type": "TextBlock", "text": "🚨 Jira DEMO-102 Sync Failure", "weight": "Bolder", "size": "Medium", "color": "Attention", "wrap": true },
        { "type": "TextBlock", "text": "Failed to synchronize Jira issue DEMO-102 to Freshworks.", "wrap": true },
        { "type": "FactSet", "facts": [
          { "title": "Entity", "value": "DEMO-102" },
          { "title": "Source", "value": "POLLING" },
          { "title": "Time", "value": "2026-11-05T14:30:00.000Z" }
        ] },
        { "type": "TextBlock", "text": "Ticket fields validation failed: Department not found", "fontType": "Monospace", "wrap": true }
      ]
    }
  }]
}
```

Workflow URLs (`*.logic.azure.com:443/workflows/...`, `*.environment.api.powerplatform.com:443/powerautomate/...`) go through the same webhook URL validation, SSRF/DNS pinning and `maxRedirects: 0` as every other webhook.

#### 6. Opsgenie (`OPSGENIE`)
Calls the Opsgenie Alerts API v2 "create alert" with `Authorization: GenieKey <apiKey>`. The destination stores `apiKey` (the key of an Opsgenie or Jira Service Management Operations "API" integration) and `opsgenieRegion` instead of a webhook URL:

| `opsgenieRegion` | Endpoint |
|---|---|
| `US` (default) | `https://api.opsgenie.com/v2/alerts` |
| `EU` | `https://api.eu.opsgenie.com/v2/alerts` |
| `JSM` | `https://api.atlassian.com/jsm/ops/integration/v2/alerts` |

`JSM` targets Jira Service Management Operations, which accepts the same payload and `GenieKey`; Opsgenie ends support on 5 April 2027. The `alias` is `jira-freshworks-sync:` plus the first 32 hex characters of the SHA-256 of the same entity and error key the 2-minute deduplication uses, so repeats of one failure on one record update one open Opsgenie alert (Opsgenie increments its count) instead of opening new ones. No priority is sent (Opsgenie default P3).

```json
{
  "message": "Jira ⟷ Freshworks Sync: Jira DEMO-102 Sync Failure",
  "alias": "jira-freshworks-sync:3b1f0c9e5a7d4e2c8f6a1b0d9c3e7a54",
  "description": "Failed to synchronize Jira issue DEMO-102 to Freshworks.\nEntity: DEMO-102\nSource: POLLING\nError: Ticket fields validation failed: Department not found",
  "source": "Jira ⟷ Freshworks Sync Hub",
  "entity": "DEMO-102",
  "tags": ["jira-freshworks-sync", "permanent-failure"],
  "details": { "entity": "DEMO-102", "source": "POLLING", "error": "Ticket fields validation failed: Department not found" }
}
```

`message` is at most 130 characters, `description` 15000, `details.error` 1000; `entity` is omitted when there is none; the second tag is `transient-failure` for a failure that is not permanent. The test alert has message "Jira ⟷ Freshworks Sync Hub: Test alert", alias `jira-freshworks-sync:test`, priority `P5` and tags `["jira-freshworks-sync", "test"]`; it opens a real alert that the operator closes. The same SSRF pinning, `maxRedirects: 0`, 2-minute deduplication and 10-per-10-minutes cap apply. Error texts never contain the key: a failed test answers `Opsgenie delivery failed; check the API key and region and try again`, a missing key `Opsgenie API key is not configured`.

---

### 2-Minute Deduplication Rate Limiting

To prevent notification spam during cascading outages or rapid retries, [`sendFailureAlert`](../src/services/notifications/alertService.ts) applies the notification preferences, a 2-minute per-entity cooldown and a rate cap independently for each destination:

```typescript
// Rate-limiting: suppress repeated alerts for the same entity within 2 minutes
const dedupeKey = `${details.entityKey || 'global'}:${details.error.substring(0, 50)}`;
const now = Date.now();
const lastSent = this.lastAlertTimes.get(dedupeKey);

if (lastSent && now - lastSent < DEDUPE_MS) { // 120_000
  return false;
}
```

- **Filters**: Nothing is sent unless `enabled` and `webhookUrl` are set. `notifyOnFailure: false` suppresses all failure alerts. Unless `notifyOnPermanentFailOnly` is explicitly `false`, only alerts flagged `permanent` are sent (fatal and exhausted queue jobs, the first authentication rejection of a job, and a server crash).
- **Routing**: Checked after these filters and before the deduplication and the per-destination cap. An alert that carries the ID of a sync rule is a rule failure: the sync handler failures, the queue worker alerts of a job that names its rule, and "Polling discovery repeatedly failed". A destination receives it when its `integrationIds` is omitted or empty (every sync rule) or contains that ID. An alert without a rule ID is a system alert: "Sync server crashed", "Database backup failed", and a failure of a job that names no rule. A destination receives it unless its `includeSystemAlerts` is `false`. An alert routed elsewhere starts no deduplication window for the destination, does not count against its cap and is not counted as suppressed. The ID of a deleted rule stays in `integrationIds` and matches nothing.
- **Key Construction**: Combines `entityKey` (e.g. `DEMO-102` or `#132442`) and the first 50 characters of the error message string.
- **Window**: 120,000 milliseconds (2 minutes). Repeated occurrences within this timeframe are discarded.
- **Redaction**: The error text is passed through the classifier's provider-text sanitizer before any channel payload is built: control characters are stripped, `Bearer`/`Basic` credentials and `token=`/`api_key=`/`password=`/`authorization=` values are replaced with `[REDACTED]`, and the text is capped at 1000 characters.
- **Per-destination cap**: At most 10 alerts per destination per 10-minute window (`MAX_ALERTS_PER_WINDOW`, `WINDOW_MS`). Excess alerts are dropped and counted; the first alert sent after the window rolls over appends `(N further alerts were suppressed in the previous period.)` to its message.
- **Non-blocking delivery**: Each destination’s webhook POST is started in the background (10 s timeout, redirects refused) and `sendFailureAlert` returns immediately, so a slow channel cannot stall the queue worker or sync handlers. If delivery fails, the entity's dedup entry is removed so the next failure can alert again.

---

## 5. Code Reference Map

| Integration Area | Source Code Path | Key Classes & Methods |
| :--- | :--- | :--- |
| **Jira REST Client** | [`src/services/jira/jiraClient.ts`](../src/services/jira/jiraClient.ts) | [`JiraClient`](../src/services/jira/jiraClient.ts), [`createIssue`](../src/services/jira/jiraClient.ts), [`transitionIssueToStatus`](../src/services/jira/jiraClient.ts), [`transitionIssue`](../src/services/jira/jiraClient.ts), [`createRemoteLink`](../src/services/jira/jiraClient.ts) |
| **Freshworks REST Client**| [`src/services/freshservice/freshClient.ts`](../src/services/freshservice/freshClient.ts) | [`FreshClient`](../src/services/freshservice/freshClient.ts), [`createTicket`](../src/services/freshservice/freshClient.ts), [`addNote`](../src/services/freshservice/freshClient.ts), [`createTask`](../src/services/freshservice/freshClient.ts) |
| **ADF Translator** | [`src/services/jira/adfHelper.ts`](../src/services/jira/adfHelper.ts) | [`adfToHtml`](../src/services/jira/adfHelper.ts), [`adfToText`](../src/services/jira/adfHelper.ts), [`textToAdf`](../src/services/jira/adfHelper.ts) |
| **Alert Service** | [`src/services/notifications/alertService.ts`](../src/services/notifications/alertService.ts) | [`AlertService`](../src/services/notifications/alertService.ts), [`sendFailureAlert`](../src/services/notifications/alertService.ts), [`sendTestAlert`](../src/services/notifications/alertService.ts) |
| **Inline Image Service** | [`src/services/sync/inlineImageService.ts`](../src/services/sync/inlineImageService.ts) | [`InlineImageService`](../src/services/sync/inlineImageService.ts), [`processFreshHtmlImagesForJira`](../src/services/sync/inlineImageService.ts) |
| **Configuration Types** | [`src/types/index.ts`](../src/types/index.ts) | [`JiraConfig`](../src/types/index.ts), [`FreshConfig`](../src/types/index.ts), [`NotificationConfig`](../src/types/index.ts) |


### Attachment download policy

Attachment downloads share a bounded Axios transport. Only the configured provider origin receives its Basic authorization header; private/on-prem configured origins remain supported. External URLs must be HTTPS on the default port and match the supported Freshworks attachment hosts (including tenant regional attachment hosts), path-style S3 (`s3.amazonaws.com` or `s3.<region>.amazonaws.com`) with a Freshworks CDN bucket such as `cdn.freshservice.com` or a Freshworks data-center bucket (`euc|ind|aus|mec-cdn.freshdesk.com` / `.freshservice.com`) under `/data/helpdesk/attachments/`, or Atlassian media hosts. External downloads never receive provider credentials. Unknown hosts, URL user information and unsafe redirects fail closed.

Every external redirect resolves and validates public DNS addresses and pins the selected address for the connection. Proxy environment variables are not used. Downloads allow at most five redirects, 25 MiB and 30 seconds total including DNS; a file over the cap, whether announced by the provider's `size` or found while reading, fails with the one message `Attachment exceeds size limit (25 MB)` (a response aborted by the transport's `maxContentLength` is reported the same way), which the sync treats as a skipped file, not a failure ([Project Pitfalls §44](project-pitfalls.md#44-attachment-size-limits-count-the-files-of-one-note-an-oversized-file-is-skipped-once)); encoded responses are rejected to avoid unbounded decompression. Errors omit signed URLs and credentials. A newly encountered CDN host needs explicit implementation review rather than a fallback fetch.

Inline-image download/upload failures other than a size limit propagate and leave the comment unsynchronized for retry. A partial multi-image attempt can leave an earlier uploaded attachment before a later failure; a retry may upload that earlier image again. Issue creation remains protected by durable creation intents.


## Freshworks attachment download policy

Credentialed downloads use a platform-specific allowlist. Freshservice permits only the exact
`/api/v2/attachments/<positive-decimal-id>` path, including when it appears in a same-origin
redirect. Query strings, fragments, encoded or normalized path variants, and legacy
`/helpdesk/attachments/...` paths are rejected. This GET endpoint is documented under
[Download Attachment](https://api.freshservice.com/#download_attachment).
The [Freshdesk reference](https://developers.freshdesk.com/api/#delete_attachment) documents
DELETE at that path, so Freshdesk has no credentialed same-origin download paths enabled.

Provider-approved external attachment hosts are downloaded without Authorization, with DNS
validation and address pinning on every hop. These include the exact `cdn.freshdesk.com`
host, the existing legacy and regional Freshworks attachment hosts, and the restricted legacy
Freshworks path-style S3 bucket paths (global and regional). Redirects cannot return from an external host to the configured origin, except the Freshworks SaaS `/inline/attachment` token hop (exact path, HTTPS, no credentials, DNS-pinned).

For inline images, a positive decimal `data-id` is matched only against attachments returned
by the current ticket or current conversation API response. A match selects the provider's
`attachment_url` (or `content_url` / `url`) instead of HTML `src`. Missing metadata URLs fail
closed. Without a match, `src` still passes through the downloader policy and cannot authorize
registry reuse by ID. No API path is constructed from an unverified HTML ID. Private conversation
images remain excluded from Jira attachments.

Validation on 2026-11-11 confirmed that a retained Freshservice test ticket's conversation
attachments use signed regional `*-attachments.freshservice.com` URLs, and the documented
GET attachment API redirects to an external host. The live runner additionally checks byte
identity through both routes and metadata-based inline resolution with synthetic hostile HTML
and an in-memory Jira upload sink. Images pasted into the native editor were checked by hand on
Freshdesk (2026-11-26) and Freshservice (2026-12-16); their redirect chains differ
([Project Pitfalls §6](project-pitfalls.md)).

### Attachment size limits of the providers

The limit counts all files of one note (conversation), including the files already on it when a multipart `PUT` appends more; it is not a limit per ticket. Measured live on 2026-12-17 with throwaway tickets:

| Product | Limit of one note | Refusal |
|---|---|---|
| Freshservice | 40 MB (exactly 40 MiB is accepted, 40.004 MiB is refused) | `POST` and `PUT` answer HTTP 400 `{"description":"Validation failed","errors":[{"field":"attachments","message":"Total attachment(s) size is 41 MB, it should not exceed 40 MB","code":"invalid_size"}]}` |
| Freshdesk | The documentation says 20 MB; the tested account enforced 25 MB (24 MB accepted, 41 MB refused) | The same HTTP 400 with `invalid_size`. About 100 MB and more is refused by nginx with HTTP 413 and an HTML body |
| Jira Cloud | Configured per site | HTTP 413 as documented; not measured |

Sync Hub treats HTTP 413, and HTTP 400 with an `errors[].code` of `invalid_size`, as "file over a size limit" (`isAttachmentTooLarge`). Its own download cap of 25 MiB is shared by both products and both directions, so a Jira or Freshservice file over 25 MiB is not copied although a Freshservice note would take up to 40 MB. What the sync does with such a file: [Project Pitfalls §44](project-pitfalls.md#44-attachment-size-limits-count-the-files-of-one-note-an-oversized-file-is-skipped-once).

---

## 6. HTTP Tracing

Every call a Jira or Freshworks client makes inside a traced execution is written to its [debug trace](sync-engine.md#19-debug-traces). `installClientInterceptors` ([`httpTrace.ts`](../src/services/trace/httpTrace.ts)) adds one request interceptor and one response/error pair to each client's own axios instance (never to the global `axios`, so alert webhooks are not traced, and connection checks run outside any session). The same pair does the rate-limit pacing, so the order of pacing and tracing cannot differ between clients; a client without pacing keeps a synchronous request interceptor and sends in the same tick as before. Outside a session (rule preview, API routes) nothing is built or written.

- **Request:** `DEBUG HTTP <jira|fresh> → <METHOD> <path>`. The path is `config.url` with its query parameters, never the `baseURL`, and signed parameters in it are redacted. The sanitized body of a non-GET request is in the data; multipart bodies show as `[multipart]` (file names and sizes are logged by the caller, never the contents).
- **Response:** `DEBUG HTTP <p> ← <status> <METHOD> <path> in N ms`, with `paced N ms` when the request waited for the site's rate limit. A write logs its response body and, on 2xx, counts as a remote write for the [quiet rule](sync-engine.md#outcomes). A GET, and the Jira read POSTs (`search`, `search/jql`, `search/approximate-count`, `jql/match`), log a summary only: size, item count, up to 100 keys or ids, `total` / `isLast` where present. Streams and array buffers are never read. `retry-after` and `x-ratelimit-*` headers appear only on a 429 or a paced request.
- **Error:** `WARN HTTP <p> ✗ <status or code> <METHOD> <path> in N ms` with the request body kept at request time, the response body (not for streams or array buffers) and the rate-limit headers on a 429 or a paced request. The error itself is rejected unchanged.
- **Attachment downloads** (`downloadAttachment`) log the host they start from, then the outcome: bytes, content type, redirect count and final host; a failure logs its classified reason (`TOO_LARGE`, `POLICY_REJECTED`, `FAILED`). The full URL, the `Location` header, the credential and the file are never logged. The Jira media-id lookup logs the status and whether an id came back, not the signed `Location`.
- **Never logged:** request headers (so never `Authorization`), the `baseURL`, URL userinfo, and any credential key or signed URL parameter in a body or message.
