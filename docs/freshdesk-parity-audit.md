# Freshdesk ⟷ Freshservice parity audit

Audit date: 2026-12-14. Repository state: commit `618acfe`. The question: is the functionality for Freshdesk equivalent
to what exists for Freshservice? The project supports both Freshworks products through one shared client and one pair of
handlers, selected by the `platform` of a Freshworks connection. This document is a point-in-time audit of that state,
not a specification: it records what was found on the audit date and does not define required behaviour.

## Summary

The synchronization core is the same code for both products: one client (`src/services/freshservice/freshClient.ts`) and
one pair of handlers (`jiraToFresh.ts`, `freshToJira.ts`), with platform branches only for response envelopes, query
parameters, ticket URLs, field catalogue endpoints and attachment download rules. Where parity does not hold on
Freshdesk, the largest defect is sub-task sync: the option is offered in the editor and accepted by the rule API for a
Freshdesk rule, but the code calls `/api/v2/tickets/<id>/tasks`, a resource the Freshdesk reference does not contain, so
jobs of linked pairs fail and the pair may be flagged as missing on the remote side. Further Freshdesk gaps are the
Freshservice-only department setting that is accepted for Freshdesk rules without a check, rule templates and fallback
catalogues that assume Freshservice, a connection `platform` that is never checked against the domain, and lower caps on
historical migration (9,000 tickets, 300 search results) and on the total size of attachments (20 MB per ticket). Where
parity does not hold on Freshservice, the main defect is that only the primary workspace is discovered, migrated,
reconciled and scanned for creation markers; in addition, Jira to Freshservice creates only Incidents, a task in status
Blocked fails the tasks step on every pass, and attachments of 25-40 MB are not transferred. A large group of behaviours
is live-verified on one product only, almost always Freshdesk (typed custom fields, native-editor inline images,
description images, rate-limit headers), and most tests use platform-neutral mocks, so equal behaviour on Freshservice
follows from the absence of platform branches, not from observation. Migration, reconcile, manual link and rule preview
have no test on a Freshdesk connection. No finding was refuted.

Totals: 79 findings were reported by the analysts: 66 confirmed, 11 partly confirmed, 2 unverifiable, 0 refuted. The
verifiers added 9 further gaps. After merging duplicates this document has 43 entries (2 high, 17 medium, 24 low) and 8
differences that the code handles. The capability matrix has 188 rows; 119 of them were rated supported equally on both
products by the analysts, and 108 after the verifiers' corrections were applied.

## Status after the audit

Four entries were closed in the same change that added this document. The rules they introduce are in Project Pitfalls
§43 (and §32 for the editor warning of F14); the findings below and the capability matrix still describe the state on the audit date.

- **F1** (sub-task sync on Freshdesk): an enabled rule on a Freshdesk connection with sub-task sync is refused on save,
  rollback, apply and external import; the Freshworks client throws a fatal validation error before any task request on
  Freshdesk, so a pair is no longer flagged as missing remotely; the rule editor hides the option for a Freshdesk
  connection and a save from the editor turns it off.
- **F2** (department on a Freshdesk rule): refused in the same way, hidden in the editor and cleared by a save from the
  editor. A rule stored earlier keeps its department until it is saved again.
- **F4** (platform against domain): a `*.freshdesk.com` domain is accepted only with platform `freshdesk` and a
  `*.freshservice.com` domain only with `freshservice`, on create and update. Stored connections are not re-validated.
- **F19** (Freshservice task status 4, Blocked): the Jira sub-task keeps its status and the Freshworks baseline is
  recorded, so the tasks step no longer fails.

A second change closed five more entries:

- **F3** (rule templates): the 'Service request' template is offered only for a Freshservice connection, and on a
  Freshdesk connection a template sets its ticket type only when the connection has that type.
- **F5** (Freshdesk historical migration), partly: the unfiltered listing reads 100 tickets per page, which raises the
  ceiling from 9,000 to 30,000 tickets. JFSHD-164 removed that ceiling for migrations, which read tickets by update
  time. Only the 300-result limit of a custom query remains; the migration form names it for a Freshdesk rule.
- **F14** (Freshdesk statuses 6 and 7): the engine's fallback is unchanged, because a default for them would change
  what existing rules do. The rule editor now lists the connection's statuses outside 2-5 that have no Freshworks to
  Jira row as a warning on the Statuses stage.
- **F22** (custom-field suggestions): the field catalogue marks custom fields of either product and the editor
  suggests by that mark, so Freshservice fields without the `cf_` prefix are offered.
- **F41** (Freshservice naming), partly: the handler error names Freshworks, the Jira remote link of a Freshdesk pair
  carries the Freshdesk application type and icon, and the fallback field list leaves out the Freshservice-only fields
  on a Freshdesk connection. Example texts and placeholders that name Freshservice are unchanged.

Later changes closed seventeen more entries:

- **F6** (creation-marker scan on Freshdesk): the scan asks the Freshdesk listing for `include=description`, so a page of
  30 tickets is one request on both products, plus usually one ticket read per scan (the match, or a check that the
  listing does not cut descriptions; JFSHD-197). `getTicket` no longer asks for `conversations` on either product; the
  matrix and the table of handled differences describe the audit date. Checked against the API reference only: the
  sandbox accounts were suspended on 2026-12-29. See Project Pitfalls §28.
- **F7** and **F20** (attachment size limits, JFSHD-192): a file over a size limit is skipped once, with one `SKIPPED`
  entry and a ledger row, instead of failing on every pass, and a new Jira comment with an inline image over a limit
  is delivered as text first and the images follow one by one. A live check on 2026-12-17 found that the limit counts
  the files of one note, not of the ticket: 40 MB on Freshservice, 25 MB on the tested Freshdesk account, answered
  with HTTP 400 `invalid_size` (HTTP 413 from about 100 MB on Freshdesk). The own download cap of 25 MiB is unchanged,
  so a Freshservice file of 25-40 MB is still not copied. See Project Pitfalls §44.
- **F8** (tickets skipped during a scan): discovery moves `updated_since` forward between pages on both products,
  which are listed by `updated_at` (JFSHD-195). Page numbers remain only among tickets updated in the same second or
  two, or within the last five minutes. Checked live on Freshservice on 2026-12-23, not on Freshdesk. See Project
  Pitfalls §8.
- **F9** (`department_id:N` as a migration query on Freshdesk): refused with 400 before any request, alone or in a longer
  expression, typed or from a rule stored with a department, and no task is created (JFSHD-196). See Project Pitfalls §43.
- **F10** (`bypass_mandatory` and `resolution_notes` are Freshservice-only): the rule editor hides the bypass checkbox
  for a Freshdesk connection, a save from it sends the bypass off there, and the resolve-field placeholder suggests
  `cf_resolution` instead of `resolution_notes` (JFSHD-202). A Freshservice-only name typed into a resolve row of a
  Freshdesk rule is still sent top-level and refused, and the editor now warns about it (F11, JFSHD-201). See Project
  Pitfalls §43.
- **F11** (top-level field classification is not platform-aware; also the resolve-field part of F10, a Freshservice-only
  resolve field on a Freshdesk rule): the rule editor warns about a field mapping or a "Fields on resolve / close" row whose standard
  name the connection's product lacks (`category`, `urgency`, `workspace_id`, `resolution_notes` and the others on
  Freshdesk; `company_id` and `product_id` on Freshservice), and about `workspace_id` written by a Freshservice
  update. `classifyFreshField` and the engine are unchanged, and the save does not refuse such a rule. Checked on the
  sandboxes on 2026-12-18: Freshdesk refuses a create that sends one of these with HTTP 400 (`invalid_field`;
  `require_feature` for `workspace_id` and `department_id`), Freshservice refuses an update that sends `company_id` or
  `product_id` (`invalid_field`) or a different `workspace_id` (`invalid_value`), each time the whole request
  (JFSHD-201). See Project Pitfalls §43.
- **F12** (no company or product routing): a rule can name a Freshdesk company and product (JFSHD-199). The company only
  matches incoming tickets and is never sent. See Project Pitfalls §43.
- **F15** (connection test on Freshdesk): the message also reads `agent.contact.email` and `agent.contact.name`, so it
  names the agent behind a Freshdesk key (JFSHD-203).
- **F17** (primary workspace only on Freshservice): a rule can name one Freshservice workspace (JFSHD-190). Discovery,
  the Freshworks pass of link reconcile, the default migration listing and both creation-marker scans then send
  `workspace_id`; a rule without one reads the primary workspace as before. See Project Pitfalls §45.
- **F23** (rule preview and the Freshservice ticket type): the handler and the preview share the check of a mapped type
  on update (`freshUpdateWritesType`) and `createTicket` and the preview the type a create sends
  (`freshCreateTicketType`), so the preview reports the refusal and lists no `type` on a Freshservice create
  (JFSHD-204). See Project Pitfalls §10.
- **F28** (large catch-up windows): a scan stopped by the direction budget after real progress completes as a partial
  scan (JFSHD-171, Freshdesk), and since JFSHD-195 a scan of either product does so at the budget, the page limit or
  a 429, with 100 tickets per request. Left: tickets updated in the same second that one cycle cannot read. See
  Project Pitfalls §8.
- **F29** (suites without a Freshdesk connection): manual link, link reconcile, rule preview and the item flow of a
  historical migration also run on a Freshdesk connection, through the real client and answers in the Freshdesk form
  (`src/tests/helpers/freshResponses.ts`: bare records and arrays, note HTML in a `div`, listings without a description;
  JFSHD-191). `apiManualLink`, `apiRulePreview` and `creationRecovery` stay neutral (the two routes have no platform
  branch; of the recovery only the operator's reject, in `creationIntentApi`, and since JFSHD-197 the marker scan are
  covered on Freshdesk), and `taskSync` does not apply, because Freshdesk has no tasks (F1). Left: the form of a pairing
  note comes from the API reference, not from a live account, and the live runner has no migration, reconcile, manual
  link or preview scenario. See Project Pitfalls §15.
- **F30** (department-scoped migration on Freshservice): `department_id:N` now goes to `/api/v2/tickets/filter`, which
  accepts it, instead of the listing, which answers it with HTTP 400 (JFSHD-196; both checked live, 2026-12-16 and
  2026-12-22). See Project Pitfalls §45.
- **F32** (author name of a Freshdesk note): `getUserDisplayName` has a Freshdesk test: the name or e-mail in
  `agent.contact`, the contact after a 404 and the cache (JFSHD-191). [Sync Engine §9](sync-engine.md) names the contact endpoint.
- **F40** (raw catalogue names in the field-mapping picker): the picker offers the ticket keys (`group_id`,
  `product_id`) and corrects a rule saved with the form field names when it is opened. The values had the same kind of
  defect, which the audit did not list: the editor saved option names where Freshworks takes a number. Groups and
  departments, and later `status`, `priority`, `urgency`, `impact`, `source` and `product_id` (JFSHD-198), are offered
  with their id or code, and the editor warns about option rows, default values and fallback values without one. See
  Project Pitfalls §32.
- **F43** (example query of the migration form): the example is `created_at:>'2024-01-01'`, which the filter endpoints of
  both products take, and the form adds the Freshdesk limits for a Freshdesk rule (JFSHD-196).

Live checks on a Freshservice account on 2026-12-16 (JFSHD-193; `main` at `e3b9680`) answered five entries. The
results are in the Project Pitfalls sections named here:

- **F24** (typed custom fields): text, paragraph, dropdown, date, number, multi-select and dependent fields were written
  in both directions and cleared from Jira, and the live runner's Freshworks to Jira checks saw no echo (§9; the runner
  does not cover dependent fields). The type strings differ, as the entry suspected: a multi-select is
  `custom_multi_select_dropdown`, which auto-map now pairs too (JFSHD-205), and a dependent field is `nested_field`. A date
  field can hold a time, so its day could shift in a Jira date field; the connection now has a time zone of dates
  (JFSHD-206).
- **F25** (native-editor inline images): images pasted into a description and a private note reached Jira with the same
  bytes (§6).
- **F26** (Jira images in Freshworks): `--media` gave the outcome `inline` for comment and description images (§3).
- **F31** (rate limits), partly: direct API calls confirmed the header names and the `Retry-After` of a real 429. The
  Hub's own pacing and pause were not exercised there, and per-endpoint sublimits share the site's one bucket (§20).
  Contrary to F28, `X-RateLimit-Total` of the Freshservice ticket listing is its sublimit, not the account limit; the
  rest of F28 was closed later (JFSHD-195, see above).
- **F39** (`/api/v2/agents/me`): it answers 200 with the agent's id for an administrator's key and for the sync agent's
  key.

The same session answered the open question of **F30**: Freshservice rejects `department_id` on the ticket listing with
HTTP 400 (`invalid_field`), so the default migration of a rule with a department failed until JFSHD-196 (above).

## Method and limits

Six analysts read the code by area (Freshworks client and API layer, Jira to Freshworks, Freshworks to Jira and polling,
comments and attachments, migration and recovery, setup and dashboard). Three verifiers then re-checked every finding
adversarially against the code and against the official API references (developers.freshdesk.com/api and
api.freshservice.com/v2). Where a verifier's corrected statement or severity differs from the analyst's, the verifier's
version is used here. The verifiers also added gaps of their own and corrected capability rows; those corrections are
applied in the matrix and the verifier-added gaps are included as findings with slugs prefixed `verifier-`.

Limits of the audit:

- No live call was made to any Jira or Freshworks instance. Provider responses were not observed; for example, the HTTP
  status that Freshdesk gives for a task endpoint it does not have is inferred from the reference, not seen.
- The official references could not be read in full: the fetched text of the Freshdesk reference stopped at about
  243,000 characters and that of Freshservice at about 324,000, so some sections (agents, contacts, requesters,
  departments, the Freshservice task paths) rest on repository documentation, repository tests or memory. The
  `apiSource` of each finding is stated below.
- Unit suites were mostly not run; only `src/tests/jiraFreshdesk.test.ts` (3 of 3 passed) and
  `src/tests/freshClient.test.ts` (48 passing) were executed. Other suites were inspected, not run.
- Not covered by the analysts (deduplicated):
  - the live test suite (`scripts/test-live.mjs` and the `live-*.mjs` helpers), which was not run and not read in
    detail;
  - per-platform validity of each mapped standard field, and the Freshservice priority matrix;
  - whether a new note or an edited note changes the ticket's `updated_at` on each platform, which decides whether
    comment changes of linked pairs arrive through discovery or only through the sweep;
  - the expiry time of a signed `attachment_url` during a long job with rate-limit pauses, and the HTTP status each
    platform returns when the attachment size limit is exceeded (answered by JFSHD-192 on 2026-12-17: HTTP 400 with
    the error code `invalid_size` on both products, HTTP 413 from nginx on Freshdesk at about 100 MB and more);
  - the sort key of the Freshservice ticket listing under `order_type=asc`, and its deep-pagination behaviour;
  - requester e-mail notification of a public note created from Jira, and the portal visibility of transferred files;
  - the database-side code of manual link, unlink and creation intents, the CLI (`src/cli/configCli.ts`), parts of
    `public/index.html` and `src/routes/api.ts`, and most of `src/web/parts` (grep only);
  - Project Pitfalls sections 5, 7, 13, 14 and 41 (searched by keyword only, so a limitation marked here as undocumented
    may be documented there), and `docs/sync-engine.md` section 17 beyond link reconcile.

## Findings

Severity is the verifier's. Verdict is the least certain verdict among the merged source ids (Confirmed, Partly,
Unverifiable); a Partly or Unverifiable entry states what remains unproven. The Documented column says whether the
repository already documents the finding (Yes, Partly, No). Status is `Fixed` or `Partly fixed` for the entries closed after the audit, `Verified` or `Partly verified` for the ones
a later live check answered (see "Status after the audit") and `Open` otherwise. Evidence references
are `path:line` from the audit data. "Provider fact check" names how the provider-side fact was established:
`official-reference-fetched` (the official API reference was read), `repo-docs`, `repo-tests-or-fixtures`, `memory`, or
`none-needed` (the finding is about the repository only).

### Gaps on Freshdesk

| # | Finding | Severity | Verdict | Documented | Status |
|---|---|---|---|---|---|
| F1 | Sub-task sync is offered and saved for Freshdesk rules but calls ticket-task endpoints Freshdesk does not have | High | Confirmed | No | Fixed |
| F2 | A Freshservice department id is accepted on a Freshdesk rule and sent or matched there | Medium | Confirmed | Partly | Fixed |
| F3 | Rule templates carry Freshservice ticket types and are not platform-aware | Medium | Confirmed | No | Fixed |
| F4 | A Freshworks connection's `platform` is never checked against its domain | Medium | Confirmed | No | Fixed |
| F5 | Freshdesk historical migration stops at 9,000 tickets, or at 300 results with a query | Medium | Confirmed | Yes | Partly fixed |
| F6 | Creation-marker scan reads every candidate ticket separately on Freshdesk | Medium | Confirmed | No | Fixed |
| F7 | Total attachment size per ticket is 20 MB on Freshdesk and is not handled | Medium | Confirmed | No | Fixed |
| F8 | Freshdesk discovery orders by `updated_at`, so a ticket changed during a scan can be skipped | Medium | Partly | Partly | Fixed |
| F9 | A `department_id:N` migration filter is not refused on a Freshdesk connection | Low | Partly | No | Fixed |
| F10 | `bypass_mandatory` is Freshservice-only and `resolution_notes` is a Freshservice-only resolve field | Low | Partly | Partly | Fixed |
| F11 | Top-level field classification is not platform-aware | Low | Partly | Partly | Partly fixed |
| F12 | No company or product routing for new Freshdesk tickets | Low | Confirmed | Partly | Fixed |
| F13 | Freshdesk outbound-email tickets do not accept `subject` or `description` updates | Low | Partly | No | Open |
| F14 | Freshdesk statuses 6 and 7 have no default mapping to Jira | Low | Confirmed | No | Fixed |
| F15 | Connection test does not show the authenticated agent on Freshdesk | Low | Confirmed | No | Fixed |
| F16 | A Freshdesk connection on a custom domain cannot download attachments from the regional host | Low | Confirmed | Partly | Open |

#### F1. Sub-task sync is offered and saved for Freshdesk rules but calls ticket-task endpoints Freshdesk does not have

- On Freshservice: `GET/POST/PUT /api/v2/tickets/<id>/tasks` exist, and Jira sub-tasks and ticket tasks are mirrored in
  both directions.
- On Freshdesk: the option can be enabled in the wizard, the rule API and declarative apply, and the code calls the same
  three endpoints with no branch on the platform. The Freshdesk reference has no Tasks resource. Freshworks to Jira
  calls `getTasks` for every linked ticket; Jira to Freshworks calls it only for issues that have sub-tasks, for every
  polled sub-task and for a manual link. Fields, comments and attachments are written first (the task step is last in
  `runSideEffects`), then the job ends FAILED with an alert. If Freshdesk answers exactly 404, the queue worker marks
  the pair `missingRemote` and the linked sweeps skip it until a later job reads both records (the mark is then cleared
  and set again). With any other 4xx the job fails the same way but without the mark.
- Operator impact: after the checkbox is ticked, every linked pair produces failed jobs, "a record was not found"
  entries in the Inbox and fatal alerts, sweeps skip the pairs, and manual link answers 502. Reconcile after a restore
  links no pair because it uses the same link step (outcome ERROR for each proven pair), so enabling the rule afterwards
  would create duplicates. Nothing in the editor or the rule API warns about it.
- Evidence: `src/services/freshservice/freshClient.ts:554-597`, `src/services/sync/subtaskSync.ts:232`,
  `src/services/sync/syncEngine.ts:235-237`, `src/services/queue/queueWorker.ts:392-409`,
  `src/services/sync/manualLinkService.ts:193`, `public/index.html:3353-3360`.
- Provider fact check: `official-reference-fetched`. The Freshservice Tasks section was retrieved; the Freshdesk Quick
  Reference has no Tasks section and none of the roughly 243,000 characters read contains a `/tasks` endpoint. The
  response code Freshdesk gives for that path is not described in the reference and was not observed.
- Documented: No. `docs/sync-engine.md` section 12 and `docs/configuration.md` (Subtask Sync) speak of Freshservice
  tasks but never say Freshdesk is unsupported. No test covers sub-task sync on a Freshdesk connection.
- Suggested fix: refuse or ignore `subtaskSync.enabled` when the rule's Freshworks connection is Freshdesk (rule save,
  wizard, and the three resource call sites, including manual link), hide the checkbox as is done for Department, and
  state the limitation in the docs. Confirm the real Freshdesk status code on a sandbox first.
- Source ids: `client-api-tasks-called-on-freshdesk`, `jira-to-fresh-subtask-sync-freshdesk-404`,
  `fresh-to-jira-polling-subtasks-404-freshdesk`, `migration-recovery-freshdesk-subtask-rule-breaks-link`,
  `setup-ui-api-subtask-sync-offered-on-freshdesk`, `verifier-subtask-jira-to-freshdesk-and-manual-link` (rated high by
  the verifier; the manual link and reconcile effects were rated medium when reported separately).

#### F2. A Freshservice department id is accepted on a Freshdesk rule and sent or matched there

- On Freshservice: `department_id` is a regular ticket attribute. A rule creates tickets in its department and routes
  new tickets by it, and a default Freshworks to Jira migration filters the listing by it.
- On Freshdesk: departments do not exist. `getDepartments` returns an empty list without a request and the wizard hides
  the picker, but the rule schema accepts `freshDepartmentId` without checking the platform. A value that reaches a
  Freshdesk rule outside the wizard (rule API, import, declarative apply, or a legacy rule that is first given a
  Freshdesk connection) is sent as `department_id` in the create `POST`, never matches a new ticket
  (`ticket.department_id` is absent, so every new ticket is skipped with "Ticket department ID none does not match"),
  and turns the default migration filter into `department_id:N`, which fails with "Cannot verify migration department
  scope". The wizard clears the value only when an already assigned connection is changed.
- Operator impact: the rule looks healthy but creates nothing from Freshdesk and, assuming Freshdesk rejects the unknown
  field, fails every Jira to Freshdesk create. The hidden field cannot be seen or cleared in the UI; only an API save or
  an edited export file removes it. Severity was lowered from high to medium by the verifier because it needs a rule
  moved between platforms and imported rules arrive disabled.
- Evidence: `src/routes/api.ts:202`, `src/services/freshservice/freshClient.ts:264`,
  `src/services/sync/jiraToFresh.ts:430`, `src/services/sync/freshRouting.ts:7`,
  `src/web/parts/wizard/editor.ts:453-458`, `src/services/migration/migrationEngine.ts:47-54`.
- Provider fact check: `official-reference-fetched` (Freshdesk has no department attribute; its reference defines
  `invalid_field` for unknown fields). The HTTP status for an unknown `department_id` is not named there and was not
  observed. One merged id (`verifier-department-id-in-create-payload`) rests on memory.
- Documented: Partly. `docs/api-reference.md:1471` and `docs/external-integrations.md` say departments are Freshservice
  only; the consequence of a stale id is not described. No test saves a Freshdesk rule with `freshDepartmentId`.
- Suggested fix: refuse or clear `freshDepartmentId` in `saveRule` when the connection is Freshdesk, stop sending
  `department_id` from `createTicket` on Freshdesk, and clear it in the wizard when the selected connection is
  Freshdesk.
- Source ids: `client-api-department-routing-freshservice-only`, `jira-to-fresh-department-id-on-freshdesk`,
  `migration-recovery-cross-platform-rule-keeps-department`, `setup-ui-api-department-on-freshdesk`,
  `verifier-department-id-in-create-payload`.

#### F3. Rule templates carry Freshservice ticket types and are not platform-aware

- On Freshservice: the three templates ('Service request', 'ITSM incident', 'Bug escalation') set `freshTicketType` to
  `Service Request` or `Incident`, which are the Freshservice ticket types.
- On Freshdesk: the templates are shown for any connection and `applyRuleTemplate` writes the template's type without
  regard to the platform; saving passes with 200. 'Service request' sets the type `Service Request` with direction
  FRESH_TO_JIRA, and if the account has no such type the rule matches no ticket; the other two narrow Freshworks to Jira
  to tickets of type `Incident`. The only mitigation is an amber warning "is not a ticket type on this Freshdesk", shown
  only when the type catalogue has loaded, and it does not block saving.
- Operator impact: the template saves without an error, but the rule syncs nothing or only part of the tickets.
- Evidence: `src/services/setup/ruleTemplates.ts:42-85`, `src/web/parts/wizard/editor.ts:154,198`,
  `public/index.html:3069-3070`, `src/web/parts/wizard/options.ts:32-35`, `src/tests/ruleTemplates.test.ts:45-58`.
- Provider fact check: `memory` (that `Incident` is a default Freshdesk type and `Service Request` is not); the
  verifier's own item (`verifier-service-request-template-on-freshdesk`) needed no provider fact.
- Documented: No (`docs/configuration.md` section 4.1 describes the templates and names only Freshservice).
  `ruleTemplates.test.ts` checks only that every template saves on both platforms.
- Suggested fix: filter or adapt the templates by platform; for Freshdesk do not offer 'Service request' and do not set
  a ticket type, or take it from the connection's type catalogue.
- Source ids: `setup-ui-api-templates-not-platform-aware`, `verifier-service-request-template-on-freshdesk`.

#### F4. A Freshworks connection's `platform` is never checked against its domain

- On Freshservice: the default `platform` in the API and in the form is `freshservice`, so a Freshservice connection is
  normally correct without any action.
- On Freshdesk: the schema accepts a `*.freshservice.com` or `*.freshdesk.com` domain for either platform, and the
  connection test succeeds on `/api/v2/agents/me` or, on a 404, on the alternative field endpoint, so a wrong platform
  passes the test and is saved. The connection then runs through the other platform's branches (`include`, `type`,
  `bypass_mandatory`, ticket URL, migration query endpoint, credentialed download permission). The site key includes the
  platform, so the same domain with a different platform is treated as a different site; a test fixture even saves
  `{ platform: 'freshdesk', domain: 'a.freshservice.com' }`.
- Operator impact: a Freshdesk operator who leaves the platform select untouched gets a green connection test and
  failures or wrong behaviour later, in sync runs. Two connections to one site with different platforms are not seen as
  the same site for 1:1 linking. What Freshdesk answers to `include=conversations,tags` was not verified.
- Evidence: `src/routes/api.ts:255-267`, `src/services/freshservice/freshClient.ts:127-168`,
  `src/web/parts/connections.ts:36`, `src/db/database.ts:258-262`, `src/tests/connections.test.ts:1632-1645`.
- Provider fact check: `official-reference-fetched` for the endpoint differences; `memory` for part of the analyst's
  basis. The failures that follow were not observed.
- Documented: No. No test saves a mismatching domain through the API.
- Suggested fix: when custom hosts are off, derive the platform from the domain suffix or reject a mismatch with 400,
  and preselect the platform in the form from the entered domain; otherwise probe one platform-specific endpoint
  (`ticket_form_fields` against `ticket_fields`) during the test.
- Source ids: `client-api-platform-not-verified` (analyst kind unproven-parity),
  `setup-ui-api-platform-domain-mismatch`.

#### F5. Freshdesk historical migration stops at 9,000 tickets, or at 300 results with a query

- On Freshservice: the code has no page limit for either the unfiltered listing or the custom query, and the
  Freshservice reference names none for `/tickets/filter`.
- On Freshdesk: the unfiltered listing uses a fixed `per_page=30` and throws on page 301, that is 9,000 tickets (the
  newest, because the default order is `created_at` descending), although the provider allows 300 pages of 100 (30,000).
  A user query goes to `/api/v2/search/tickets` and is rejected after 10 pages or when `total` exceeds 300. The task
  ends FAILED with no cursor to continue, and Freshdesk search excludes archived tickets. The migration form does not
  warn.
- Operator impact: a Freshdesk helpdesk with more than 9,000 tickets cannot be backfilled in one run; the rest must be
  cut into `created_at` ranges of at most 300 tickets each.
- Evidence: `src/services/freshservice/freshClient.ts:350-360`, `src/services/freshservice/freshClient.ts:377-390`,
  `src/services/migration/migrationEngine.ts:39-44`, `src/services/migration/migrationEngine.ts:607-717`,
  `src/tests/freshClient.test.ts:245-251`.
- Provider fact check: `official-reference-fetched`.
- Documented: Yes. `docs/migration.md` (lines 56 and 101) and `docs/external-integrations.md` (Connection Checks,
  Pagination and Query Fallbacks) state the limits; the form (`public/index.html:1768-1781`) does not.
- Suggested fix: list with `per_page=100` on Freshdesk (callers that end a scan on "fewer than 30" need the page size
  passed along), or list by `updated_at` ascending and restart from the last `updated_at` when the cap is hit, as
  polling already does.
- Source ids: `client-api-freshdesk-migration-caps`, `migration-recovery-freshdesk-backfill-caps`,
  `setup-ui-api-migration-freshdesk-filter-limits`.

#### F6. Creation-marker scan reads every candidate ticket separately on Freshdesk

- On Freshservice: the ticket listing returns `description`, so a scan page is checked with one request.
- On Freshdesk: the listing has no `description` for accounts created after 2018-11-30 (it needs `include=description`,
  which the client does not send), so the scan calls `getTicket` (with `include=conversations`, two credits) for every
  unique ticket of the list. Accounts older than that date receive the description and have no N+1. The result is the
  same, but the cost and the chance of running out of the time budget differ. The volume is limited to tickets updated
  since the attempt time minus 5 minutes: up to 100 pages (3,000 reads) for the automatic scan, 10 pages or about 20 s
  for the operator scan, which on Freshdesk more often ends "ran out of time" and demands a second confirmation.
- Operator impact: on a busy Freshdesk an uncertain creation is slower and more expensive to recover and can trip the
  site's rate-limit pause, which also holds that site's other jobs. The automatic reject, which only Freshdesk can
  complete, degrades towards the Freshservice experience.
- Evidence: `src/services/sync/creationRecovery.ts:58-76`, `src/services/freshservice/freshClient.ts:229-237`,
  `src/services/freshservice/freshClient.ts:335-343`, `src/services/sync/creationIntentService.ts:193-194`.
- Provider fact check: `official-reference-fetched`.
- Documented: No. `docs/api-reference.md` (reject, step 3) mentions reading a description where the listing has none,
  but not that this is every ticket on Freshdesk. Tests use platform-agnostic fakes and do not assert the request count.
- Suggested fix: send `include=description` on the Freshdesk listing used by the scan, or read the ticket without
  `include=conversations`.
- Source ids: `migration-recovery-freshdesk-marker-scan-n-plus-one`, `jira-to-fresh-creation-scan-hydration-freshdesk`
  (analyst kind handled-difference, merged here).

#### F7. Total attachment size per ticket is 20 MB on Freshdesk and is not handled

- On Freshservice: the provider limit on the sum of all attachments of a ticket is 40 MB, so the same defect starts at
  twice the volume.
- On Freshdesk: Jira attachments and inline images of comments go as multipart to `/tickets/{id}/notes` without a size
  check and without a platform branch. The provider limits the sum of all attachments of a ticket to 20 MB. Past the
  limit an individual attachment fails on every pass, and a new Jira comment with an inline image is not delivered at
  all, text included, because the placeholder fallback exists only in the note edit branch. The HTTP status of the
  refusal is not confirmed.
- Operator impact: an issue with several large screenshots or logs (together over 20 MB) keeps part of its files
  untransferred, with a repeating error in the Inbox, and the text of a comment with an image does not arrive either.
- Evidence: `src/services/sync/attachmentSync.ts:344-369`, `src/services/sync/commentSync.ts:251-257`,
  `src/services/sync/commentSync.ts:210`, `src/services/sync/sideEffectRecovery.ts:66-70`.
- Provider fact check: `official-reference-fetched` (20 MB on Freshdesk, 40 MB on Freshservice).
- Documented: No (the limits are not described in the docs). `sideEffectRecovery.test.ts:161-178` simulates a 413 on a
  platform-agnostic fake.
- Suggested fix: describe both platforms' limits in the docs; in the note create branch behave as in the edit branch
  (deliver the text, leave the image as a placeholder); write one SKIPPED entry for an individual attachment instead of
  failing on every sweep.
- Source ids: `comments-media-attachment-total-size-limit`.
- Fixed by JFSHD-192: the live check on 2026-12-17 showed that the limit is per note, not per ticket (100 MB in several
  notes fitted on one ticket), 25 MB on the tested Freshdesk account although the reference says 20 MB, and 40 MB on
  Freshservice, refused with HTTP 400 `invalid_size`. An individual attachment is now skipped once with one SKIPPED
  entry, and a new comment with an inline image that the note refuses is delivered as text with the images appended
  one by one. See Project Pitfalls §44.

#### F8. Freshdesk discovery orders by `updated_at`, so a ticket changed during a scan can be skipped

- On Freshservice: the listing is sent with `order_type=asc` only; its sort key is not named in the reference, so the
  comparison with Freshdesk is not proven.
- On Freshdesk: discovery reads offset pages with `order_by=updated_at` ascending, and the checkpoint is set to the scan
  start after a full pass. A ticket from an already read page that is updated during the scan (including by the engine
  itself, which writes the Jira key or link into a custom field) moves to the end, and the next ticket shifts onto the
  page already read. A loss is possible only for a ticket whose `updated_at` is covered by a single pass: a large
  catch-up after downtime, or a rule interval noticeably larger than the 5-minute overlap. At the default 120 s the
  window is 7 minutes with a 2-minute step, so each ticket is covered by 3-4 passes and a skip would have to repeat in
  all of them.
- Operator impact: a skipped ticket is read by a later cycle only if its `updated_at` is not older than the pass start
  minus 5 minutes. With an interval above 5 minutes or a large window (the morning after non-working hours, a pause,
  downtime) a new unlinked Freshdesk ticket may get no Jira issue until its next update; linked pairs are covered by the
  sweep.
- Evidence: `src/services/freshservice/freshClient.ts:336-339`, `src/services/polling/pollingService.ts:187,246`,
  `src/services/sync/handlerSteps.ts:191-200`, `docs/project-pitfalls.md:2211-2216`.
- Provider fact check: `official-reference-fetched`.
- Verdict: Partly. The mechanism exists in the code. Unproven: the scenario was not reproduced and no test covers a
  ticket changing between pages on either platform; the analyst's explanation based on 120 s was imprecise (see above).
- Documented: Partly. Project Pitfalls section 28 describes the mechanism for the marker scan and `docs/polling.md`
  (Discovery isolation and stalled jobs) covers related ground; the risk for polling with an interval above 5 minutes is
  not named.
- Suggested fix: guarantee an overlap not smaller than the rule interval and the catch-up window, or run a second pass
  of the same window right after a multi-page Freshdesk scan, or read pages from the end.
- Source ids: `fresh-to-jira-polling-freshdesk-updated-at-order-skips`.

#### Low-severity entries in this subsection

- F9. `filterTickets` sends `department_id=N` in `GET /api/v2/tickets` on Freshdesk too, and a test pins that. If
  Freshdesk rejects the unknown parameter (likely, given `invalid_field`), the dry run answers 400 and the task ends
  FAILED; if it ignores it, the local check "Cannot verify migration department scope: ticket has no department_id"
  fires (dry run 500). A consequence of F2 or of typing `department_id:N` by hand; no data is lost, only the clarity of
  the refusal suffers. Fix: refuse such a filter on a Freshdesk connection with a MigrationError 400 before any request.
  Evidence: `src/services/freshservice/freshClient.ts:363-375`, `src/services/migration/migrationEngine.ts:47-55`,
  `src/tests/freshClient.test.ts:208-222`. Verdict Partly (the provider's reaction to the parameter was not observed).
  Not documented; `docs/migration.md` section 1 item 7 gives `department_id:{freshDepartmentId}` as the default without
  a platform caveat. Source ids: `migration-recovery-freshdesk-department-query-not-gated`.
- F10. `bypass_mandatory=true` is sent only on Freshservice and is silently ignored on Freshdesk; the checkbox is
  visible on both platforms with the label 'Freshservice only', and the error hint offers it only for Freshservice.
  Separately, `resolution_notes` is only an input placeholder, but if an operator enters it in a Freshdesk rule it goes
  top-level and Freshdesk, which has no such attribute, rejects the whole update. Custom fields in `freshResolveFields`
  work on both platforms. Unproven: that closing a Freshdesk ticket fails with bypass enabled depends on whether
  Freshdesk requires fields for closure through the API. Fix: hide or disable the checkbox for Freshdesk, use a platform
  placeholder, and warn about a Freshservice-default name on Freshdesk. Evidence:
  `src/services/freshservice/freshClient.ts:323-326`, `src/services/sync/jiraToFresh.ts:641-655`,
  `public/index.html:4026-4031`, `src/web/errorHints.ts:74-83`, `src/tests/freshResolveFields.test.ts:143-160`.
  Documented: the label and `docs/configuration.md` section 3.5.1 say Freshservice only; the `resolution_notes` case is
  not described. Source ids: `client-api-bypass-mandatory-freshservice-only`, `jira-to-fresh-resolve-fields-freshdesk`
  (Partly), `setup-ui-api-bypass-mandatory-on-freshdesk` (analyst kind handled-difference).
- F11. `classifyFreshField` does not know the platform. `category`, `sub_category`, `item_category`, `urgency`,
  `impact`, `workspace_id`, `department_id` and `resolution_notes` always go top-level, so Freshdesk, which has none of
  them, rejects the whole request (on create the intent becomes rejected); symmetrically `company_id` and `product_id`
  go top-level on Freshservice. `internal_agent_id` and `internal_group_id` (Freshdesk shared ownership) are not in the
  standard list and would be sent as custom fields and rejected; `email_config_id`, `due_by`, `fr_due_by` and
  `cc_emails` are top-level on both and equally unmappable. Names reach a rule only by manual entry or from the fallback
  catalogue (see F41), so the severity was lowered. A test even pins a top-level `category` in a Freshdesk POST. Fix:
  make `classifyFreshField` platform-dependent or validate mappings at rule save, and correct the Freshdesk test.
  Evidence: `src/services/sync/fieldMapping.ts:2-19`, `src/services/sync/fieldMappers.ts:313-316`,
  `src/services/freshservice/freshPayload.ts:1-4`, `src/tests/jiraFreshdesk.test.ts:12`. Verdict Partly. Documented
  partly: `docs/configuration.md:390` requires targets valid for the provider. Source ids:
  `jira-to-fresh-fs-only-standard-fields-on-freshdesk`, `jira-to-fresh-freshdesk-top-level-fields-unmappable`.
- F12. A rule routes new tickets by type, department and group. Freshdesk has no department, and there is no rule-level
  counterpart by `company_id` or `product_id`; those exist only as field-mapping targets and trigger-filter aliases with
  a hand-typed id. A default migration without a department reads the whole helpdesk, and handler-side filtering means
  more queued jobs and SKIPPED entries. Tickets created from Jira without such mappings have no company and no product.
  Two rules cannot be separated by company in their scope. Evidence: `src/services/sync/freshRouting.ts:4-9`,
  `src/services/freshservice/freshClient.ts:176-180`, `src/web/parts/wizard/mappings.ts:141`,
  `src/services/migration/migrationEngine.ts:608`. Documented partly: departments being Freshservice-only is documented,
  the missing company and product scope is not. Source ids: `jira-to-fresh-no-company-product-routing`,
  `fresh-to-jira-polling-no-company-product-routing` (analyst kind handled-difference),
  `migration-recovery-no-company-scope-on-freshdesk`, `setup-ui-api-no-company-product-routing`.
  Fixed by JFSHD-199: a rule can name a Freshdesk company and product. The company only matches incoming tickets, because
  Freshdesk refuses a company the requester does not belong to (checked live on 2026-12-17, on an Enterprise plan).
- F13. Freshdesk does not allow changing `subject` or `description` of a ticket created as outbound email (source 10),
  and the code does not check the ticket source: a Jira summary or description change sends a `PUT` with those fields
  together with the others. What Freshdesk answers (400 for the whole request or silently ignoring the two fields) is
  not established, so "the update is rejected entirely" is not proven. It concerns only tickets created in Freshdesk as
  outbound email and linked through Freshdesk to Jira. Fix: omit `subject` and `description` for `source = 10` and write
  a SKIPPED log entry; first check the response live. Evidence: `src/services/sync/jiraToFresh.ts:529-531`,
  `src/services/freshservice/freshClient.ts:305-327`. Verdict Partly; no test on either platform. Not documented. Source
  ids: `jira-to-fresh-freshdesk-outbound-ticket-update`.
- F14. Without a `statusMappings` row, `resolveFreshStatusToJira` returns a name only for codes 2-5; for 6 and 7 (the
  built-in Freshdesk Waiting on Customer and Waiting on Third Party) it returns `undefined` and Jira gets no transition.
  The behaviour is documented in `docs/configuration.md:432` (a code without a row leaves the Jira status unchanged),
  but that text calls everything from 6 custom, which is wrong for Freshdesk. The wizard shows the account's real
  statuses, so configuration solves it. Fix: warn in the wizard when an account status has no row in the matrix for
  Fresh to Jira. Evidence: `src/services/sync/statusPriorityMapping.ts:23-38`, `docs/configuration.md:432`. Not
  documented as a Freshdesk case. Source ids: `fresh-to-jira-polling-freshdesk-default-statuses-6-7`.
- F15. `testConnectionById` reads `data.agent?.email`, but in a Freshdesk response the agent's e-mail and name are
  nested in `contact`, so the message is only "Connection works." with no name; the wizard's agent catalogue already
  accounts for `contact.email`. It is harder to notice that the key belongs to a person and not to a bot account. Fix:
  also read `data.agent?.contact?.email` and `contact.name`. Evidence: `src/web/parts/connections.ts:180-181`,
  `src/web/parts/wizard/metadata.ts:51-61`. Not documented; no test. Source ids:
  `setup-ui-api-connection-test-identity-freshdesk`.
- F16. The host `<tenant>.attachments-<region>.freshdesk.com` is approved only when the connection's hostname equals
  `<tenant>.freshdesk.com`, and the `/inline/attachment` hop requires an origin on `*.freshdesk.com` or
  `*.freshservice.com`. A Freshdesk connection on a vanity domain (possible only with
  `ALLOW_CUSTOM_PROVIDER_HOSTS=true`) therefore does not download attachments of that host form ("Attachment host
  rejected"); other host forms do not depend on the connection domain. Freshservice on a vanity domain has a
  credentialed `/api/v2/attachments/<id>` path on its own origin. Not observed on a real vanity account. Using the
  `<tenant>.freshdesk.com` name as the domain avoids it. Evidence: `src/services/http/attachmentDownloader.ts:35-54`,
  `src/services/http/attachmentDownloader.ts:97`, `src/routes/api.ts:265-267`,
  `src/tests/attachmentDownloader.test.ts:196-207`. Documented partly: Project Pitfalls section 6 describes the tenant
  scoping, not the vanity-domain consequence. Provider fact check: `repo-docs`. Source ids:
  `client-api-freshdesk-custom-domain-attachments`, `comments-media-freshdesk-custom-domain-cdn`.

### Gaps on Freshservice

| # | Finding | Severity | Verdict | Documented | Status |
|---|---|---|---|---|---|
| F17 | Only the primary workspace is discovered, migrated, reconciled and scanned on Freshservice | High | Confirmed | Yes | Fixed |
| F18 | Jira to Freshservice can create only Incidents | Medium | Confirmed | Yes | Open |
| F19 | A Freshservice task in status 4 (Blocked) fails the tasks step on every pass | Medium | Confirmed | No | Fixed |
| F20 | Freshservice files of 25-40 MB exceed the download cap and are not transferred | Medium | Confirmed | Partly | Fixed |
| F21 | Rejecting an uncertain creation on Freshservice always needs a second confirmation | Low | Confirmed | Yes | Open |
| F22 | Custom-field suggestions in the editor are filtered by the `cf_` prefix, which Freshservice fields do not have | Low | Confirmed | No | Fixed |
| F23 | Rule preview does not reproduce the Freshservice refusal to change the ticket type | Low | Confirmed | No | Fixed |

#### F17. Only the primary workspace is discovered, migrated, reconciled and scanned on Freshservice

- On Freshservice: the client never sends `workspace_id`, neither in the ticket listing, nor in `filter`, nor in
  `ticket_form_fields`. On an account with workspaces, discovery, the default-scope migration listing, the Freshworks
  pass of reconcile, the creation-marker scan and the field, status and type catalogues of the editor cover only the
  primary workspace (and global fields). Tickets of other workspaces create no Jira issue, with no error and no log
  entry; a migration completes without any sign of the omission.
- On Freshdesk: there are no workspaces and the same request covers the whole account.
- Operator impact: on a multi-workspace Freshservice account a rule silently ignores everything outside the primary
  workspace, and a rule that works with another workspace (`workspace_id` is a mappable field) is configured without
  hints from that workspace's fields. Such tickets sync only once linked. A rule cannot select a workspace. The three
  analysts' ratings were high for polling and medium for migration, reconcile and the marker scan; the highest, high, is
  used here.
- Evidence: `src/services/freshservice/freshClient.ts:335-339`, `src/services/freshservice/freshClient.ts:522-551`,
  `src/services/polling/pollingService.ts:246`, `src/services/migration/linkReconciler.ts:229`,
  `src/services/sync/creationIntentService.ts:213-217`.
- Provider fact check: `official-reference-fetched` ("only tickets from the primary workspace will be included in the
  response"; the reference has an example `GET /api/v2/ticket_form_fields?workspace_id=2`). The behaviour of
  `ticket_form_fields` without the parameter is not quoted from the reference.
- Documented: Yes. `docs/polling.md:100`, Project Pitfalls section 28 (lines 2217-2221) and section 15 (Known
  remainders), `docs/migration.md` section 1 item 7. The editor catalogues (`verifier-catalogues-without-workspace`,
  rated low) are not mentioned. No unit test sends or asserts `workspace_id`.
- Suggested fix: add an optional `freshWorkspaceId` to the rule (or use `workspace_id=0`) and pass it to
  `getUpdatedTickets`, after checking on a live account that `workspace_id=0` returns the needed fields; until then
  document `workspace_id:N` as the way to backfill other workspaces by migration.
- Source ids: `client-api-freshservice-primary-workspace-only`,
  `fresh-to-jira-polling-freshservice-primary-workspace-only`, `migration-recovery-freshservice-primary-workspace-only`,
  `verifier-catalogues-without-workspace`.
- Fixed by JFSHD-190: a rule has an optional `freshWorkspaceId`, and one rule reads one workspace; without it a
  rule reads the primary workspace as at the audit. `workspace_id=0` was not used: the live check on 2026-12-17 (an account with one
  workspace) answered it with HTTP 200 and an empty ticket list, so it would have stopped discovery silently. Discovery,
  the Freshworks pass of reconcile, the default migration listing and both creation-marker scans send `workspace_id=N`
  (a custom migration query gets `AND workspace_id:N` inside the query, because the filter endpoint refused the
  parameter on the one-workspace account), new tickets are matched on `ticket.workspace_id`, tickets created from Jira
  get the workspace, and the editor catalogues are read for it. Checked live on 2026-12-18 on the sandbox with three
  workspaces, with a rule on each of the two that are not the primary one: discovery, an edit, a create from Jira, no echo,
  the creation-marker scan and the migration dry run kept to that workspace. See Project Pitfalls §45.

#### F18. Jira to Freshservice can create only Incidents

- On Freshservice: `createTicket` refuses any type other than Incident before the request and does not send `type`; a
  rule with another type is refused when saved while enabled, and the wizard warns. On update, a mapped `type` that
  differs from the ticket's type throws and the update fails, while an equal one is removed from the payload.
- On Freshdesk: `type` is sent on both create and update.
- Operator impact: Jira to Freshservice cannot create Service Requests; for a Service Request only the Freshworks to
  Jira direction is available, and the editor shows a warning for that choice. No such limit exists on Freshdesk. The
  restriction on create is documented and deliberate.
- Evidence: `src/services/freshservice/freshClient.ts:21-27,278`, `src/services/sync/jiraToFresh.ts:617-624`,
  `src/routes/api.ts:1553-1555`, `public/index.html:3071`, `src/tests/standardFields.test.ts:28-40`.
- Provider fact check: `official-reference-fetched`.
- Documented: Yes (`docs/configuration.md` section 3, `freshTicketType`, line 362). Tested on both platforms
  (`src/tests/standardFields.test.ts`, `src/tests/jiraFreshdesk.test.ts:5-20`).
- Suggested fix: none recorded in the data (the limit is a deliberate product decision).
- Source ids: `client-api-freshservice-type-limits`, `jira-to-fresh-service-request-create-freshservice` (severity
  aligned to medium by the verifier because it is a functional gap of Freshservice).

#### F19. A Freshservice task in status 4 (Blocked) fails the tasks step on every pass

- On Freshservice: when an already linked task changes to status 4, `updateJiraTaskFromFresh` throws "Unsupported
  Freshworks task status 4". The error goes through `itemFailure` and `throwSideEffectFailures`, so the job of that pair
  is FAILED on every pass while the task stays Blocked; fields and comments of the run are already written. A task
  created directly in status 4 passes, because the status becomes the baseline.
- On Freshdesk: not applicable, there are no ticket tasks.
- Operator impact: a pair whose task is Blocked produces a failed job on every pass until the status changes.
- Evidence: `src/services/sync/subtaskSync.ts:335-338` (the map `{1: 'To Do', 2: 'In Progress', 3: 'Done'}`, otherwise
  throw) and `:301-303`, `src/services/freshservice/freshClient.ts:557`, `docs/sync-engine.md:717`.
- Provider fact check: `official-reference-fetched` (Freshservice Tasks: "1-Open, 2-In Progress, 3-Completed,
  4-Blocked").
- Documented: No. `docs/sync-engine.md:717` and the client comment describe only statuses 1-3, and `taskSync.test.ts`
  has no status 4 case.
- Suggested fix: none recorded in the data.
- Source ids: `verifier-freshservice-blocked-task-status`.

#### F20. Freshservice files of 25-40 MB exceed the download cap and are not transferred

- On Freshservice: the provider allows up to 40 MB of attachments per ticket, so a file of 25-40 MB is possible. The
  repository's own download limit of 25 MiB is shared by both platforms, so such a file does not reach Jira: the error
  repeats on every pass, and an inline image with provider metadata of that size fails the whole comment, because
  "Attachment exceeds size limit" is not treated as a policy rejection.
- On Freshdesk: the provider limit of 20 MB is below the cap, so the situation does not arise.
- Operator impact: a large file (a dump, a video) does not appear in Jira, and the pair shows an attachment error each
  time with no hint about size.
- Evidence: `src/services/http/attachmentDownloader.ts:7,210`, `src/services/sync/attachmentSync.ts:132-135`,
  `src/services/sync/inlineImageService.ts:220-227`.
- Provider fact check: `official-reference-fetched`.
- Documented: Partly. `docs/setup-guide-ua.md:572` and `docs/external-integrations.md` (Attachment download policy) name
  the 25 MiB limit, but not as a difference between platforms. The size check is tested at downloader level
  (`attachmentDownloader.test.ts`); no sync test covers a Freshservice file above the cap.
- Suggested fix: document it as a Freshservice limitation and skip with a single SKIPPED entry instead of a repeating
  error.
- Source ids: `comments-media-freshservice-large-file-cap`.
- Fixed by JFSHD-192: a file over the 25 MiB cap is skipped once with one SKIPPED entry and a ledger row, and an inline
  image of that size becomes `[Image omitted]` instead of failing the comment. The cap itself is unchanged, so a
  Freshservice file of 25-40 MB is still not copied (raising it raises the memory per queue slot). Freshdesk accepted
  25 MB per note on the tested account, so the statement about 20 MB below the cap does not hold there. See Project
  Pitfalls §44.

#### Low-severity entries in this subsection

- F21. On Freshdesk a bounded scan in `created_at` order with no match lets the operator reject an uncertain Jira to
  Freshworks creation in one step. On Freshservice the marker scan has no `order_by`, lists one workspace (the rule's since JFSHD-190, the primary one
  without a workspace), cannot see a ticket in another workspace (possible when the rule maps `workspace_id`), and a scan with no match always answers
  `searchIncomplete`, so the operator must confirm a second time (`markerSearchedManually`, "I searched; reject
  anyway"). The rule is deliberate, fails safe and is documented; no duplicate is created, the cost is more manual work.
  Evidence: `src/services/freshservice/freshClient.ts:335-339`, `src/services/sync/creationRecovery.ts:46-82`,
  `src/services/sync/creationIntentService.ts:213-217`, `src/tests/freshClient.test.ts:836-850`. Documented: Project
  Pitfalls section 28 and `docs/api-reference.md` (creation-intents/reject, step 3). Its text names one workspace since
  JFSHD-190: "Sync Hub reads one Freshservice workspace at a time, so a scan without a match is not proof that no ticket
  has the marker". Source ids:
  `client-api-freshservice-reject-scan-never-proves-absence`, `jira-to-fresh-creation-recovery-freshservice-workspace`,
  `migration-recovery-freshservice-reject-needs-second-confirmation`.
- F22. The suggestion lists for `freshCustomFieldForIssueKey` and the Jira link field take only fields whose name starts
  with `cf_`. Freshdesk custom fields have such names, so the list is complete there; Freshservice names may have no
  prefix, so the list is empty or incomplete and the key must be typed by hand, with no protection against a mistyped
  name. Writing into the field does not depend on this; auto-map recognises both platforms through `default` /
  `default_field`. Whether a particular account has fields without `cf_` must be checked live. Fix: pass a custom marker
  from the server and filter by it, as `isFreshCustom` does. Evidence: `src/web/parts/wizard/mappings.ts:126-130`,
  `public/index.html:3398-3402`, `src/services/setup/autoMapping.ts:128-130`, `src/tests/autoMapping.test.ts:34-42`. Not
  documented; `dashboardBindings.test.ts:297` pins the `cf_` filter. Source ids:
  `jira-to-fresh-custom-field-suggestions-cf-prefix`, `fresh-to-jira-polling-cf-prefix-suggestions-freshservice`,
  `setup-ui-api-fresh-custom-field-datalist-cf-prefix`.
- F23. For a linked pair with a mapping into `type`, rule preview shows a `type` row with `changes: true` and no error,
  while the real Jira to Freshservice sync throws "Freshservice ticket type cannot be changed by a field mapping" and
  the whole update fails; on create, preview lists `type` among the proposed fields although the client removes it from
  the `POST`. The check lives in the handler, not in `ruleMapping.ts`, so the rule "preview never re-implements mapping"
  (Pitfalls section 10) does not help. On Freshdesk preview and sync agree. Evidence:
  `src/services/sync/rulePreview.ts:159-166,189-223`, `src/services/sync/jiraToFresh.ts:617-624`,
  `src/services/freshservice/freshClient.ts:278`. Not documented. Provider fact check: `none-needed`. Source ids:
  `verifier-preview-type-refusal-freshservice`.

### Parity not proven

| # | Finding | Severity | Verdict | Documented | Status |
|---|---|---|---|---|---|
| F24 | Typed custom fields are live-verified only on Freshdesk | Medium | Partly | Yes | Verified |
| F25 | Native-editor inline images are live-verified only on Freshdesk | Medium | Confirmed | Yes | Verified |
| F26 | Inline display of Jira images through the attachment page URL is live-verified only on Freshdesk | Medium | Confirmed | Yes | Verified |
| F27 | Linked pairs whose Freshdesk ticket is archived are untested and may break | Medium | Partly | No | Open |
| F28 | Large catch-up windows can loop on both platforms; the partial cursor needs Freshdesk Enterprise | Medium | Confirmed | Partly | Fixed |
| F29 | Migration, reconcile, manual link and rule preview have no test on a Freshdesk connection | Medium | Confirmed | Yes | Fixed |
| F30 | Department-scoped migration on Freshservice relies on an undocumented list parameter | Medium | Confirmed | No | Fixed |
| F31 | Rate-limit pacing was checked live only on Freshdesk | Low | Confirmed | Yes | Partly verified |
| F32 | The author-name lookup for Freshdesk notes has no test | Low | Confirmed | No | Fixed |
| F33 | The attachment host allowlist comes from one tenant per platform | Low | Unverifiable | Yes | Open |
| F34 | Conversation kinds (source, incoming) are not filtered | Low | Confirmed | No | Open |
| F35 | Note-body equivalence after an interrupted embed models only the Freshdesk serialiser | Low | Confirmed | No | Open |
| F36 | No tag length limit is applied when labels are written as tags | Low | Unverifiable | No | Open |
| F37 | A connection without `platform` behaves partly as Freshservice and partly as Freshdesk | Low | Partly | No | Open |
| F38 | The external configuration importer is tied to one tenant-specific field name | Low | Partly | No | Open |
| F39 | `/api/v2/agents/me` is not in the Freshservice reference | Low | Confirmed | Yes | Verified |
| F40 | The field-mapping picker stores raw catalogue names that the mapper does not know | Low | Confirmed | No | Fixed |

#### F24. Typed custom fields are live-verified only on Freshdesk

- On Freshservice: the code path for typed custom fields is shared with Freshdesk and no platform branch exists. Writing
  `''` instead of `null` for `custom_text` and `custom_paragraph` by type from the field catalogue, reading dates,
  multi-selects and nested fields in the Freshworks to Jira direction, and the auto-map type strings (`custom_date`,
  `custom_multi_select`) were not checked on Freshservice, neither live nor by a platform-specific unit test.
- On Freshdesk: checked on a sandbox (`docs/project-pitfalls.md:860-863`); typed fields were also checked through the
  Freshdesk admin API in the Freshworks to Jira direction.
- Operator impact: on Freshservice, clearing or writing a typed field from Jira may be rejected (400 for the whole
  update) in cases that work on Freshdesk, or the reverse; a divergence in the shape of custom values would appear only
  in production. In the worst case auto-map skips some Freshservice fields and they must be mapped manually; it creates
  no wrong mappings. Equality is not proven and no defect was found.
- Evidence: `src/services/sync/ruleMapping.ts:65-83`, `src/services/freshservice/freshClient.ts:517-520`,
  `docs/project-pitfalls.md:883-884`, `src/services/setup/autoMapping.ts:148-152`, `src/tests/helpers/connections.ts:8`.
- Provider fact check: `repo-docs` and `repo-tests-or-fixtures`. `src/tests/jiraFreshdesk.test.ts` was run (3 of 3
  passed); the live suite was not run. The Freshdesk ticket fixture in that test contains a `category` field that
  Freshdesk does not have.
- Verdict: Partly. The substance holds; the analyst's count was inaccurate: `handleFreshEvent` with a Freshdesk config
  is exercised by three suites (`jiraFreshdesk`, `overlappingRules`, `mappingResync`), not one. The Freshservice
  behaviour itself remains unproven.
- Documented: Yes. Project Pitfalls section 9, Known remainders ("checked on a sandbox"; "Freshservice was not
  checked").
- Suggested fix: parametrise the key handler suites (`typedJiraFieldSync`, `triggerFilterGroups`, `linkedSweep`,
  `missingRemote`) over both platforms with realistic ticket fixtures and run the typed-field live check on
  Freshservice.
- Source ids: `jira-to-fresh-typed-custom-fields-unverified`, `fresh-to-jira-polling-typed-fields-live-freshdesk-only`,
  `setup-ui-api-automap-freshservice-field-types-unverified`.

#### F25. Native-editor inline images are live-verified only on Freshdesk

- On Freshservice: the code allows the same `/inline/attachment?token` hop for `*.freshservice.com`, but the docs state
  that the `data-id` contract of the Freshservice native editor was not verified. If Freshservice behaves differently,
  an image pasted by an agent or customer directly into the editor reaches Jira as the text `[Image omitted]`, without
  any visible error. The actual behaviour is unknown.
- On Freshdesk: the redirect chain through the tenant origin was verified live (`docs/project-pitfalls.md:629-640`).
- Operator impact: on Freshservice, images pasted into a note or description may arrive in Jira as text.
- Evidence: `src/services/http/attachmentDownloader.ts:94-101`, `src/services/sync/inlineImageService.ts:210-227`,
  `docs/project-pitfalls.md:629-640`, `docs/external-integrations.md:625-630`,
  `src/tests/attachmentDownloader.test.ts:453-498` (token hop only from the base tenant `tenant.freshdesk.com`).
- Provider fact check: `repo-docs`.
- Documented: Yes (`docs/external-integrations.md`, Freshworks attachment download policy, last paragraph; Project
  Pitfalls section 6).
- Suggested fix: paste an image into a Freshservice note and description, capture the redirect chain, and add it to
  `attachmentDownloader.test.ts`.
- Source ids: `comments-media-native-inline-freshservice-unverified`.

#### F26. Inline display of Jira images through the attachment page URL is live-verified only on Freshdesk

- On Freshservice: `<img src=/helpdesk/attachments/<id>>` is embedded in the same way on both platforms, but the dated
  live confirmations (access only after sign-in, the tag kept in the description, a quiet resync) exist only for
  Freshdesk. On Freshservice only the fact that a multipart `PUT` appends files to the same note is confirmed live
  (2026-11-26). The live runner also accepts the result `attachment_only`, and `docs/live-testing.md` itself allows that
  on Freshservice the file may stay in the note, so a run does not prove inline display. This also affects the Jira
  description images (capability rows corrected to unknown on Freshservice).
- On Freshdesk: confirmed live.
- Operator impact: on Freshservice an image from Jira may remain the text `[Image: file]` or be visible only as an
  attachment of the private note; the operator gets no error. Requester visibility on the portal of transferred files is
  not checked on either platform.
- Evidence: `src/services/freshservice/freshClient.ts:85-92`, `src/services/sync/descriptionImageSync.ts:300-330`,
  `docs/project-pitfalls.md:455-457`, `docs/live-testing.md:49,76`, `scripts/live-media-checks.mjs:86-89`.
- Provider fact check: `repo-docs`.
- Documented: Yes. Project Pitfalls section 3 (end) asserts it for both platforms, but the verification date is given
  only for Freshdesk.
- Suggested fix: run `--media` on a Freshservice sandbox requiring the outcome `inline` and record the date in Pitfalls
  section 3.
- Source ids: `comments-media-attachment-page-url-freshservice-unverified`.

#### F27. Linked pairs whose Freshdesk ticket is archived are untested and may break

- On Freshservice: no section about archived tickets was found in the part of the reference that was read.
- On Freshdesk: closed tickets are archived after 120 days without activity, and the API has separate endpoints
  (`/api/v2/tickets/archived/{id}` and `/api/v2/tickets/archived/{id}/conversations`). The code knows only
  `/api/v2/tickets/{id}` and `/api/v2/tickets/{id}/conversations`. What the regular endpoints return for an archived
  ticket is not described in the reference, so the consequence for old closed pairs (a 404 giving `missingRemote`, or
  daily failed jobs with another code, or an undelivered comment) is a hypothesis.
- Operator impact: on a long-lived Freshdesk account old closed pairs may gradually become "Record missing" or produce
  daily failed jobs although both records exist. Freshdesk search also excludes archived tickets (see F5).
- Evidence: `src/services/freshservice/freshClient.ts:230,404-411,472`,
  `src/services/polling/pollingService.ts:270-279`, `src/services/queue/queueWorker.ts:392-409`,
  `docs/external-integrations.md:249`.
- Provider fact check: `official-reference-fetched` for the existence of the archive endpoints only.
- Verdict: Partly. Unproven: the response code of the regular endpoints for an archived ticket; it needs a sandbox
  account with archived tickets. No test uses an archived ticket (`missingRemote.test.ts` models 404 and
  `deleted:true`).
- Documented: No (a side mention "archive ... restrictions still apply" in `docs/migration.md` and
  `docs/external-integrations.md:249`; nothing for linked pairs and sweeps).
- Suggested fix: check the status code for an archived ticket on a sandbox; read `/tickets/archived/{id}` as a read-only
  fallback, or take such pairs out of the closed sweep with a separate status instead of "Record missing"; at least
  describe the limitation and add a clear hint.
- Source ids: `fresh-to-jira-polling-freshdesk-archived-tickets`, `comments-media-freshdesk-archived-conversations`
  (analyst kind freshdesk-gap; the verifier judged it the same problem).

#### F28. Large catch-up windows can loop on both platforms; the partial cursor needs Freshdesk Enterprise

- On Freshservice: no partial cursor exists; the listing stops with an error at 10,000 pages. The budget of 120 s is
  checked before the page limit, and a 429 or budget exhaustion keeps the checkpoint, so the next cycle starts from page
  1.
- On Freshdesk: the partial cursor (the checkpoint set to the `updated_at` of the last ticket) exists only at page 301.
  Pacing reads only the account-wide `X-RateLimit-Total` and `X-RateLimit-Remaining` and does not account for the
  listing sublimit (Freshdesk Growth 40, Pro 100, Enterprise 200 per minute; Freshservice 40/70/120/140), so a scan runs
  into a 429 on the sublimit. 300 pages in 120 s need 150 calls per minute, so the cursor is reachable only on Freshdesk
  Enterprise or with an add-on. A window larger than the sublimit times 30 tickets is never read completely on either
  platform; the difference is only the practically unreachable Freshdesk cursor.
- Operator impact: after a long downtime on a busy account discovery on both platforms may loop (the same first pages, a
  429, a pause of the whole site and with it that site's queue). The documented "checkpoint advances to that ticket's
  `updated_at`" works for Freshdesk only on Enterprise. The way out is the same for both: Bulk Migration or manual
  intervention.
- Evidence: `src/services/polling/pollingService.ts:16,235,295`, `src/server.ts:99`,
  `src/services/queue/rateLimitPause.ts:137-146`, `src/tests/polling.test.ts:134,164,177`, `docs/polling.md:101`.
- Provider fact check: `official-reference-fetched`. Not reproduced live.
- Documented: Partly. `docs/polling.md` (Limits: "Large catch-up windows may require operational intervention") and
  Project Pitfalls section 8; the dependence on the rate limit and the budget is not mentioned. The tests use a fake
  client without time or rate limits.
- Suggested fix: set a partial cursor on Freshdesk also when the budget runs out or on a 429 (the `updated_at` order
  allows it); for Freshservice at least request `per_page=100` so the window is three times larger.
- Source ids: `fresh-to-jira-polling-catch-up-partial-progress`.

#### F29. Migration, reconcile, manual link and rule preview have no test on a Freshdesk connection

- On Freshservice: the suites for these features use platform-agnostic fakes with the default `freshservice` connection;
  the live suite has no migration, reconcile, manual link or preview scenario for either platform.
- On Freshdesk: only `filterTickets`/`getUpdatedTickets`, the page cap and resume in reconcile, reject of a creation
  intent and the URL in the links list are covered. The suites `apiManualLink`, `manualLinkEngine`, `rulePreview`,
  `apiRulePreview`, `reconcileLinksEngine`, `migrationEngine`, `creationRecovery` and `taskSync` do not mention
  Freshdesk.
- Operator impact: a Freshdesk regression in these features would reach an operator before any test. The riskiest is
  reconcile: a pairing note that Freshdesk returns in a different form is reported as unrecognised. That fails closed,
  but nothing gets linked.
- Evidence: `src/tests/helpers/connections.ts:8`, `src/tests/apiReconcileLinks.test.ts:903-940`,
  `src/tests/apiMigrationLinks.test.ts:598-644`, `scripts/test-live.mjs:18`.
- Provider fact check: `none-needed` (a finding about the repository's tests).
- Documented: Yes, in part: Project Pitfalls section 15 (Known remainders): "The pairing template is verified against
  what the code writes, not on a live account."
- Suggested fix: add a Freshdesk variant of the manual-link, preview and reconcile fixtures (bare-array envelopes,
  Freshdesk note HTML) and a live manual-link/reconcile check behind `--platform`.
- Source ids: `migration-recovery-untested-on-freshdesk`.

#### F30. Department-scoped migration on Freshservice relies on an undocumented list parameter

- On Freshservice: for a rule with `freshDepartmentId` the default Freshworks to Jira migration calls
  `GET /api/v2/tickets?department_id=N&updated_since=1970...`. `department_id` is not among the list filters in the
  Freshservice reference (`filter`, `requester_id`, `email`, `updated_since`, `type`, `workspace_id`). If the API
  ignores it, the whole primary workspace is read and filtered locally (`ticketsInMigrationScope`); if it rejects it,
  the default migration fails. The analysts had marked this path supported (capability row corrected to partial on
  Freshservice).
- On Freshdesk: the same parameter goes out where `department_id` does not exist at all (see F2 and F9).
- Operator impact: department-scoped Freshservice migration works only if the API tolerates the unknown parameter; the
  reaction to it was not checked, so a failure or a slower full read are both possible.
- Evidence: `src/services/freshservice/freshClient.ts:363-375`, `src/services/migration/migrationEngine.ts:46-55` (a
  comment on inconsistent support), `src/tests/freshClient.test.ts:208-222` (checks only that the parameter is sent, on
  a mock).
- Provider fact check: `official-reference-fetched` (View List of Tickets names the filters above; the reaction to an
  unknown parameter was not checked).
- Documented: No. No document in `docs/` records a live check of this parameter.
- Suggested fix: none recorded in the data.
- Source ids: `verifier-department-scoped-migration-freshservice-parameter`.

#### Low-severity entries in this subsection

- F31. Pacing and the pause on a 429 share one `fresh` branch for both products and read `x-ratelimit-total`,
  `x-ratelimit-remaining`, `x-ratelimit-account-window-end-at` and `retry-after`; both references list the same headers.
  `X-RateLimit-Sublimit-*` is read on neither platform, so a per-endpoint limit is reached through a 429 and a pause.
  Live-verified only on Freshdesk, as the docs say. On Freshservice a busy rule may hit sublimit 429s more often than
  the pacing suggests; each is a site pause without a lost attempt, not a failure. Evidence:
  `src/services/queue/rateLimitPause.ts:129-148`, `docs/project-pitfalls.md:1755-1758`,
  `src/tests/queueRetryPolicy.test.ts:296-327`, `src/tests/freshClient.test.ts:1053-1089`. Documented: Project Pitfalls
  section 20 ("Freshservice was not checked live"). Source ids:
  `client-api-rate-limit-headers-freshservice-not-live-checked`.
- F32. The Freshdesk path for the author name of a note (`agents/<id>`, then `contacts/<id>`, name from `name` or
  `contact.name`) has no unit test: all three `getUserDisplayName` tests create a Freshservice client with
  `{agent:{...}}` and `{requester:{...}}` shapes. The code reads both shapes, so no defect is visible; a regression
  would show "Freshworks User" instead of the name and would not break delivery, which is why the severity was lowered
  to low. Fix: add a Freshdesk case (agent with `contact.name`, contact fallback on 404) and mention `contacts` in
  `docs/sync-engine.md` section 9. Evidence: `src/services/freshservice/freshClient.ts:418-449`,
  `src/tests/freshClient.test.ts:482-542`, `src/services/sync/commentSync.ts:566-573`. Provider fact check: `memory`.
  Not documented (the docs mention only the agent and requester endpoints). Source ids:
  `client-api-display-name-contacts-untested`, `comments-media-author-lookup-freshdesk-untested`.
- F33. The attachment host allowlist is compiled from observations of one tenant per platform; a new host form gives
  "Attachment host rejected" until the code changes. Unverifiable: whether tenants of other regions have another host
  form cannot be established, because the references show only examples and the analyst's assumption came from memory.
  The risk is symmetric for both platforms, so as a parity gap it is low; the only asymmetry (the Freshdesk CDN host
  only for the configured tenant) is F16. Fix: collect real `attachment_url` values from tenants of other regions of
  both platforms and add the forms, and meanwhile show a clear hint for "Attachment host rejected". Evidence:
  `src/services/http/attachmentDownloader.ts:35-54`, `src/services/sync/inlineImageService.ts:220-227`,
  `docs/project-pitfalls.md:641-651`, `src/tests/attachmentDownloader.test.ts:28-33,84-93,196-207`. Documented: Project
  Pitfalls section 6 and `docs/external-integrations.md`. Provider fact check: `repo-docs`. Source ids:
  `comments-media-attachment-host-allowlist-regions`.
- F34. `copiesFreshConversation` looks only at the bot `user_id`, the marker and `private`; the `source` and `incoming`
  fields are not read, and the source sets differ between the platforms, so service records (for example feedback or
  status) can reach Jira, different on each platform. Whether status, meta and feedback records appear in the
  Freshservice listing was not checked. For replies the author in the header becomes `from_email` (the support mailbox,
  not an agent name) on both platforms. Fix: decide which sources to copy per platform and add a test with real
  conversation shapes. Evidence: `src/services/sync/commentSync.ts:384-388,566`. Provider fact check:
  `official-reference-fetched`. Not documented. Source ids: `comments-media-conversation-kinds-unfiltered`.
- F35. `equivalentFreshNoteBodies` normalises only what is known about Freshdesk (outer `div`, `p` to `div`, `br`, a
  line break after `</div>`). It matters only in the narrow case of an interrupted embed. If Freshservice serialises
  note HTML differently, a retry takes the difference for an agent edit: the image stays a placeholder and
  `inlineMediaComplete` never becomes true, so the comment is re-read on every pass with extra `getIssue` and
  `getConversations` calls. No error is shown to the operator; Freshservice serialisation was not checked. Fix: capture
  the body of a freshly created note on a Freshservice sandbox and add a serialiser test. Evidence:
  `src/services/sync/commentSync.ts:156-160,471-492`, `src/tests/freshInlineImages.test.ts:152-188` (the Freshdesk
  fixture only), `docs/project-pitfalls.md:451-452`. Provider fact check: `repo-docs`. Not documented. Source ids:
  `comments-media-note-body-equivalence-freshdesk-only`.
- F36. The code does not limit the length of tags when labels are written as tags on either platform. The only basis for
  a 32-character limit on Freshdesk is a comment in a live script (`scripts/live-field-checks.mjs:189`); the official
  reference does not state it and the Freshservice limit is unknown. A single long Jira label may stop the whole Jira to
  Freshdesk update of the pair (400) until it is removed or excluded by `labelTagFilter`. Unverifiable: this is a
  possible risk for both platforms, not a proven difference. Evidence: `src/services/sync/jiraToFresh.ts:597-612`,
  `scripts/live-field-checks.mjs:189`. Provider fact check: `repo-tests-or-fixtures`. Not documented. Source ids:
  `jira-to-fresh-tag-length-limit`.
- F37. Building the create input and the preview treat a missing `platform` as Freshservice (`?? 'freshservice'`), while
  `createTicket`, the bypass and the type check on update compare strictly with `'freshservice'` and so behave as
  Freshdesk without a platform. The only save path of a connection (`src/routes/api.ts:876`) goes through a schema with
  `default('freshservice')` and the `FreshConfig` type makes `platform` mandatory, so in operation this is unreachable
  unless the database holds rows saved before that default existed (not checked). The real effect is in tests: handler
  suites with `getFreshConnectionConfig: () => ({})` run a hybrid path that matches neither platform. Evidence:
  `src/services/sync/jiraToFresh.ts:408,617`, `src/services/sync/rulePreview.ts:151`,
  `src/services/freshservice/freshClient.ts:278`, `src/db/database.ts:1083-1086`, `src/types/index.ts:52`. Verdict
  Partly. Not documented. Source ids: `jira-to-fresh-platform-default-inconsistent`.
- F38. `freshCustomFieldForIssueKey` is set only when `right.id` or `right.internalFieldId` equals the literal
  `thirdparty_ticket_id`, and `freshTicketType` is taken from `type.right.name` verbatim; the only fixture is
  Freshservice-shaped. This is tied to the field name of one tenant, not to the platform: another Freshservice tenant
  without that field gets the same result as Freshdesk (the key is imported as an ordinary field mapping and the
  cross-reference field stays empty). A rule imported from a Freshdesk configuration may thus lack the cross-reference
  field (no field proof for reconcile) and may carry a ticket type that no Freshdesk ticket has, which silently excludes
  every new ticket. Imported rules arrive disabled, so a review can catch it; whether the external tool has Freshdesk
  exports at all is unknown. Evidence: `src/services/migration/externalConfigImporter.ts:160,309`,
  `src/fixtures/external_config_demo.json:1484`, `docs/migration.md:327`. Verdict Partly. Not documented
  (`docs/migration.md` section 3 gives `thirdparty_ticket_id` only as an example). Source ids:
  `migration-recovery-external-import-freshservice-shaped`.
- F39. The client relies on `/api/v2/agents/me` for both platforms. The index of the Agents section of the Freshservice
  reference has no such endpoint; Freshdesk documents it. If Freshservice answers 404, the test passes through
  `ticket_form_fields`, but `serviceAgentId` stays empty and must be typed by hand (the fallback is described in
  `docs/external-integrations.md:247`); then the bot filter of comments rests on markers only. Community reports say the
  endpoint works with an API key, but the official reference gives no guarantee, and the setup guide promises
  "Automatically detected when saved" for both. Coverage is mocks only (`src/tests/freshClient.test.ts:35-95`).
  Evidence: `src/services/freshservice/freshClient.ts:127-138,275`, `src/routes/api.ts:839`. Documented: Yes (fallback
  and manual `serviceAgentId`). Provider fact check: `official-reference-fetched`. Source ids:
  `setup-ui-api-agents-me-undocumented-on-freshservice`.
- F40. The field-mapping picker assigns the field name from the catalogue (`ticket_form_fields` or `ticket_fields`).
  Names that equal API keys (`category`, `urgency`, `impact`, `status`, `priority`, `source`) are classified as standard
  and written correctly. `group`, `agent`, `department`, `ticket_type` and `requester` on Freshservice, and `group`,
  `agent`, `product`, `company`, `ticket_type` and `requester` on Freshdesk, go to `custom_fields.<name>` and are
  rejected; no Freshdesk standard field of its own (`company` to `company_id`, `product` to `product_id`) works from the
  picker. The trigger-filter picker converts these names through an alias table and the field-mapping picker does not.
  The defect is shared by both platforms; the asymmetry is only in which platform-specific standard fields coincide with
  API keys. The field names come from the repository's alias table, not from the reference. Evidence:
  `public/index.html:4572-4575`, `src/web/parts/wizard/metadata.ts:357-365`,
  `src/web/parts/wizard/mappings.ts:110-115,141`, `src/services/sync/fieldMapping.ts:2-19`. Provider fact check:
  `repo-tests-or-fixtures`. Not documented. Source ids: `verifier-picker-raw-catalogue-names`.

### Wording, labels and documentation

| # | Finding | Severity | Verdict | Documented | Status |
|---|---|---|---|---|---|
| F41 | Freshservice names, branding and field fallbacks are shown to Freshdesk operators | Low | Confirmed | No | Partly fixed |
| F42 | Constants and docs call platform-neutral comment behaviour Freshdesk-specific | Low | Confirmed | No | Open |
| F43 | The migration filter hint is one example for both products | Low | Confirmed | No | Fixed |

#### Low-severity entries in this subsection

- F41. A Freshdesk operator sees the error text "Jira or Freshservice connection is missing", the sub-task option text
  with "Freshservice child tasks", placeholders and labels that name Freshservice, a fallback field catalogue
  (`defaultFreshFields`, used when the field endpoint returns 403 and an empty list) with ITSM fields (`department_id`,
  `category`, `sub_category`, `item_category`, `urgency`, `impact`) that Freshdesk would reject on write, and a SKIPPED
  reason about a department id. The Jira remote link of a Freshdesk pair has the correct URL (`/a/tickets/<id>`) but the
  application type `com.freshworks.freshservice` and the `freshservice.com` favicon, because the single
  `createRemoteLink` call passes no `iconUrl`; this also applies to manual-link artifacts. `docs/configuration.md:659`
  describes the remote link URL only as `/helpdesk/tickets/<id>`. The default Jira filter
  `labels CONTAINS 'freshservice-integration'` and the Fresh-side default `status CONTAINS 'Pending Third-Party'` are
  the same for both platforms, so they are a tenant-specific default, not a parity difference. The ticket-type fallback
  is already platform-aware. Cosmetic, except that in fallback mode a field can be mapped that does not exist on
  Freshdesk. Fix: use neutral "Freshworks" in texts, a platform-specific fallback field list, and pass `iconUrl` and
  application type from the platform. Evidence: `src/services/sync/freshToJira.ts:73,139`,
  `src/web/parts/wizard/catalogues.ts:25-42`, `src/services/jira/jiraClient.ts:388-407`,
  `src/services/sync/handlerSteps.ts:220`, `public/index.html:3358`. Source ids:
  `jira-to-fresh-freshservice-branding-on-freshdesk`, `fresh-to-jira-polling-freshservice-wording-on-freshdesk`,
  `setup-ui-api-freshservice-wording-and-fallbacks`, `client-api-fallback-field-catalogue-freshservice-shaped`,
  `verifier-jira-remote-link-icon-freshservice`. Not documented.
- F42. Comments on constants and the docs call the auto-release of a reservation after 5 minutes and the skipping of an
  upload on 400/413/422 Freshdesk-specific, although the code applies them without a platform check;
  `docs/sync-engine.md` also says "map to Freshservice Private Notes". Only the wording is wrong. A reader may conclude
  that on Freshservice a rejected upload fails the comment or that a reservation waits for the operator. Fix: remove
  "Freshdesk" from these sentences in `docs/sync-engine.md` section 9 and from the constant comments. Evidence:
  `src/services/sync/commentSync.ts:16-19`, `docs/sync-engine.md:584,591`. Source ids:
  `comments-media-docs-platform-wording`.
- F43. The placeholder `updated_since=2024-01-01T00:00:00Z` of the migration form is one for both platforms; any
  non-empty text other than `department_id:N` is quoted and sent as a query to `/tickets/filter` or `/search/tickets`,
  where it is not filter syntax. The error is the same on both platforms, so this is a shared defect of the hint, not a
  parity difference; only the allowed fields and the limits differ. An operator copying the hint gets a provider error.
  Fix: show a per-platform example, for instance `created_at:>'2024-01-01' AND status:2`, with the Freshdesk 300-result
  note. Evidence: `public/index.html:1777`, `src/services/freshservice/freshClient.ts:378-383`, `docs/migration.md:101`.
  Provider fact check: `official-reference-fetched`. Not documented. Source ids:
  `migration-recovery-migration-filter-hint`.

## Differences that are handled

These differences are closed by explicit branches or by shape-tolerant code and are not parity gaps. All were confirmed
by the verifiers with severity low, except where stated. A difference that the analysts listed as handled but that the
verifiers merged into a gap is included in that gap's source ids (F5, F6, F10, F12).

| Difference | How the code handles it | Evidence | Source id |
|---|---|---|---|
| Response envelopes, field endpoints, tags, status choices, agent shapes: Freshservice wraps (`{ticket}`, `{tickets}`), Freshdesk returns bare objects; field endpoint is `ticket_form_fields` or `ticket_fields`; Freshservice needs `include=tags` | Every read accepts both shapes; the field endpoint is chosen by platform with a fallback on 404; both status-choice forms and both agent forms are parsed. Embedded `include=conversations` is never read, yet costs an extra credit on both products (symmetric). A test note: the Freshdesk fixture in `src/tests/jiraFreshdesk.test.ts:43` uses `name: 'type'` and `field_type: 'default_type'`, while the real field is `default_ticket_type`. | `src/services/freshservice/freshClient.ts:233,236,524`, `src/services/setup/autoMapping.ts:102-125`, `src/web/parts/wizard/metadata.ts:52-59` | `client-api-envelopes-and-field-endpoints-handled` |
| Mapping a Jira field into `type` on update (severity medium) | On Freshdesk `type` goes into the `PUT`; on Freshservice a differing type throws "Freshservice ticket type cannot be changed by a field mapping" and fails that run's update, an equal type is removed from the payload. The branch fires only when `platform === 'freshservice'`, so without a platform it behaves like Freshdesk. Rule preview does not reproduce the refusal (F23). Tested only for Freshservice. | `src/services/sync/jiraToFresh.ts:617-624`, `src/services/freshservice/freshClient.ts:317-321`, `src/tests/sync.test.ts:413` | `jira-to-fresh-type-change-on-update` |
| Listing wrappers, `tags` through `include` for Freshservice only, ticket URL by platform, `order_by` for Freshdesk only, 300-page limit | Closed by explicit branches in the client and the polling loop. Caveat: the path `/helpdesk/tickets/{id}` for Freshservice is not checked against the reference, because it is the agent UI and not an API path. | `src/services/freshservice/freshClient.ts:49-52,233,340`, `src/services/polling/pollingService.ts:233-245`, `src/tests/freshClient.test.ts:28-31,434` | `fresh-to-jira-polling-handled-differences` |
| `getTicket` asks for `include=conversations` (Freshservice: `conversations,tags`) | The embedded conversations are never read: sync takes them from the separate paged endpoint, so the Freshdesk truncation to 10 does not affect comments. The extra credit is spent on both products, more on Freshservice (conversations cost 2 credits, tags one more, and tags are needed there). | `src/services/freshservice/freshClient.ts:229-237,467` | `comments-media-include-conversations-unused` |
| Credentialed attachment download | Allowed only for Freshservice, on the exact path `/api/v2/attachments/<id>` on the connection's origin; Freshdesk downloads only external signed URLs without the key. A deliberate security policy; no operator-visible difference. | `src/services/http/attachmentDownloader.ts:61-85`, `src/tests/attachmentDownloader.test.ts:160-190`, `src/tests/freshClient.test.ts:937-958` | `comments-media-credentialed-download-path` |
| Resuming an incomplete reconcile listing | Freshdesk listing is ordered by `updated_at` with a 300-page cap and the incomplete-listing message names the `updated_at` of the last ticket read; Freshservice has no `order_by`, a 10,000-page cap, and a rerun starts from the beginning of the window. Both are covered by a test and reported in the task's errors; links already made are kept. | `src/services/migration/linkReconciler.ts:213-244`, `src/services/freshservice/freshClient.ts:335-343`, `src/tests/apiReconcileLinks.test.ts:903-940` | `migration-recovery-reconcile-listing-resume` |
| Migration filter reading and envelope shapes | The listing accepts both a bare array and `{tickets}`; the filter reads `results` on Freshdesk and `tickets` on Freshservice, checks `total` and throws on any other shape. The key name `results` for Freshdesk search comes from the repository's tests; the reference confirms only that `total` is returned with the result. | `src/services/freshservice/freshClient.ts:357-358,384`, `src/tests/freshClient.test.ts:208-243,852-889` | `migration-recovery-envelopes-and-endpoints-handled` |
| Ticket type validation at rule save | Only Freshservice is restricted: a non-Incident type for a direction that creates tickets gives 400 in save, apply, external import and before create. Freshdesk accepts any string and sends it as `type`; an unknown type gives only a UI warning when the types have loaded. The save check applies only to an enabled rule. A mistake in the type name on Freshdesk shows up only at the first Jira to Freshworks create (a failed job) or as no matches from Freshworks to Jira. | `src/services/freshservice/freshClient.ts:21-27`, `src/routes/api.ts:1543-1556`, `src/web/parts/wizard/options.ts:32-35` | `setup-ui-api-ticket-type-validation-asymmetry` |

## Capability matrix

Each table lists the capabilities compared in one area. Status values: `supported`, `partial`, `unsupported`,
`not-applicable`, `unknown`. "Tested on" is where the behaviour was exercised: `both`, `freshservice-only`,
`freshdesk-only`, `platform-agnostic-mocks` (unit tests with platform-neutral fakes), `none`, `unknown`. Rows changed by
a verifier's capability correction say so in the Note column.

### Freshworks client and API layer (`client-api`)

| Capability | Freshservice | Freshdesk | Tested on | Note |
|---|---|---|---|---|
| Authentication and base URL (Basic apiKey:X, domain normalised to https://host) | supported | supported | platform-agnostic-mocks | One axios client for both products, no platform branch (src/services/freshservice/freshClient.ts:66-83, 30-46). Domain suffix check accepts `*.freshservice.com` and `*.freshdesk.com` alike (src/routes/api.ts:255-267). |
| Connection test and bot agent id auto-fill (GET /api/v2/agents/me, then field-endpoint fallback) | supported | supported | both | agents/me first, unwrapped as data.agent \|\| data; fallback order ticket_form_fields/ticket_fields is swapped per platform (freshClient.ts:127-168); serviceAgentId is filled from agent.id (src/routes/api.ts:839). agents/me is documented for Freshdesk only; on Freshservice it works with Basic auth but is undocumented. |
| Detecting a wrong platform selection when a connection is saved | unsupported | unsupported | none | No check ties the domain to the platform and agents/me answers on both products, so a mismatched connection passes the test (freshClient.ts:127-133; api.ts:325 defaults platform to 'freshservice'). See F4. |
| Agent-portal ticket URL (Jira remote link, dashboard link rows) | supported | supported | both | /helpdesk/tickets/`<id>` on Freshservice, /a/tickets/`<id>` on Freshdesk (freshClient.ts:49-52; used by src/services/sync/linkRow.ts:31 and handlerSteps.ts:108,220). |
| Read one ticket (envelope unwrap, tags) | supported | supported | both | GET /api/v2/tickets/`<id>` with include=conversations,tags on Freshservice and include=conversations on Freshdesk; unwrapped as data.ticket \|\| data (freshClient.ts:229-237). The embedded conversations are never read by any caller, yet the include costs an extra API credit on both products. |
| Create ticket (requester fallback to the bot agent, numeric id normalisation, custom_fields) | supported | supported | both | POST /api/v2/tickets with status/priority defaults 2, requester_id = serviceAgentId when no email or requester is mapped (freshClient.ts:258-285); normalizeFreshPayload coerces ids for fields of both products, including company_id and product_id (freshPayload.ts:1-4). |
| Ticket type on create | partial | supported | both | Freshservice: only Incident; 'type' is deleted from the payload and any other type is refused before the call (freshClient.ts:21-27, 278). Freshdesk: any configured type is sent as 'type' (freshClient.ts:279). |
| Update ticket (subject, description, status, priority, responder, pass-through standard fields, custom_fields) | supported | supported | both | PUT /api/v2/tickets/`<id>`, same payload builder, unwrapped as data.ticket \|\| data (freshClient.ts:292-328). |
| Change ticket type through a field mapping on update | unsupported | supported | unknown | On Freshservice a mapped 'type' that differs from the ticket's type throws and an equal one is dropped (src/services/sync/jiraToFresh.ts:617-624); on Freshdesk it is passed through to the PUT. |
| Bypass mandatory fields on the resolving update (bypass_mandatory=true) | supported | unsupported | both | Sent only when platform is freshservice; silently not sent on Freshdesk (freshClient.ts:323-326). The wizard checkbox is shown for both platforms with the text 'Freshservice only' (public/index.html:4027-4030). |
| Incremental discovery listing (GET /api/v2/tickets?updated_since, ascending, 30 per page) | partial | supported | both | Freshdesk adds order_by=updated_at and has a 300-page cap handled with a partial cursor (freshClient.ts:335-343; src/services/polling/pollingService.ts:234-245). Freshservice gets no order_by and, without workspace_id, lists only the primary workspace (docs/polling.md:100). Since JFSHD-190 a Freshservice rule can name a workspace (F17); the row describes the audit date. |
| Creation-marker scan that can prove 'no ticket has the marker' (reject of an uncertain creation) | unsupported | supported | both | Freshdesk scan lists by order_by=created_at (freshClient.ts:336; src/services/sync/creationRecovery.ts:62). On Freshservice a scan without a match is always reported incomplete (src/services/sync/creationIntentService.ts:213-217). |
| Historical listing for bulk migration without a query | partial | partial | both | Both send updated_since=1970-01-01; Freshdesk throws after page 300, i.e. 9,000 tickets at the fixed per_page=30 (freshClient.ts:347-360). Corrected by the verifier: Freshservice is partial, because the listing (src/services/freshservice/freshClient.ts:354-356) is sent without `workspace_id` and covers only the primary workspace on accounts with workspaces. Since JFSHD-190 a Freshservice rule can name a workspace (F17); the row describes the audit date. |
| Bulk migration with a custom query expression | supported | partial | both | Freshservice /api/v2/tickets/filter (data.tickets, total); Freshdesk /api/v2/search/tickets (data.results, total), refused above 10 pages or 300 results (freshClient.ts:378-390). The searchable fields differ per product and the query is passed through unchanged. |
| Department routing and department catalogue | supported | unsupported | both | getDepartments returns an empty list on Freshdesk without a request (freshClient.ts:176-180) and the wizard hides the picker (public/index.html:3074). There is no company_id based equivalent for Freshdesk. |
| Group catalogue and group routing | supported | supported | platform-agnostic-mocks | GET /api/v2/groups paged 100 per page, wrapped or bare list accepted (freshClient.ts:183-185, 194-211). |
| Agent catalogue for user mappings (agent object shape) | supported | supported | both | GET /api/v2/agents paged (freshClient.ts:171-173); the editor reads Freshservice first_name/last_name/email and Freshdesk contact.name/contact.email (src/web/parts/wizard/metadata.ts:56-57). |
| Agent lookup by e-mail (assignee auto-map) | supported | supported | both | GET /api/v2/agents?email=; the result is re-checked locally against email or contact.email (freshClient.ts:214-227). |
| Author name of a note (agent, then requester or contact) | supported | supported | freshservice-only | agents/`<id>` then requesters/`<id>` (Freshservice) or contacts/`<id>` (Freshdesk); name read from first_name/last_name, name or contact.name (freshClient.ts:418-449). Only the Freshservice path has a unit test (src/tests/freshClient.test.ts:482-501). |
| Ticket field catalogue, status choices and ticket types | partial | supported | both | ticket_form_fields (Freshservice) or ticket_fields (Freshdesk) with a 404 fallback to the other; type taken from field_type or type (freshClient.ts:522-551). Status choices of both shapes are parsed in src/services/setup/autoMapping.ts:102-125. Corrected by the verifier: Freshservice is partial, because `ticket_form_fields` (src/services/freshservice/freshClient.ts:524-530) is requested without `workspace_id` and returns only global fields and fields of the primary workspace. Since JFSHD-190 a Freshservice rule can name a workspace (F17); the row describes the audit date. |
| Clearing a text custom field ('' instead of null) | unknown | supported | platform-agnostic-mocks | getTicketFieldTypes feeds clearFreshTextFieldsWithEmptyString for custom_text and custom_paragraph on both platforms (freshClient.ts:517-520; src/services/sync/ruleMapping.ts:65-83). The null rejection was observed on a Freshdesk sandbox only (docs/project-pitfalls.md:860-863). Corrected by the verifier: Freshservice is unknown, because the behaviour was checked neither live nor by a platform-specific unit test (docs/project-pitfalls.md:860-863, 883-884), and Freshdesk is supported on the strength of the sandbox check. |
| Add a public or private note, with or without files | supported | supported | platform-agnostic-mocks | POST /api/v2/tickets/`<id>`/notes as JSON or multipart (body, private, attachments[]), unwrapped as data.conversation \|\| data (freshClient.ts:393-412). Both references document the same attributes and private=true default. |
| Edit an existing note (PUT /api/v2/conversations/`<id>`), also appending files | supported | supported | platform-agnostic-mocks | Same request on both; response unwrapped as data.conversation \|\| data (freshClient.ts:455-465). Both references say only public and private notes can be edited; verified live on both sandboxes per docs/project-pitfalls.md:488-489. |
| List all conversations of a ticket (30 per page, 100-page cap) | supported | supported | platform-agnostic-mocks | GET /api/v2/tickets/`<id>`/conversations, bare array or data.conversations, stops at a short page, fails after 3,000 conversations (freshClient.ts:467-481). The 10-conversation limit of include=conversations is avoided on both because the embed is not used. |
| Upload a Jira attachment as a private note | supported | supported | platform-agnostic-mocks | Multipart POST to /notes; returns the raw body (freshClient.ts:483-500) and the caller unwraps both shapes (src/services/sync/attachmentSync.ts:370). |
| Download a Freshworks attachment | supported | supported | both | Freshservice: credentialed GET on /api/v2/attachments/`<id>` only, then approved CDN hosts; Freshdesk: never credentialed, signed CDN/S3 hosts and the /inline/attachment token hop (src/services/http/attachmentDownloader.ts:35-54, 61-75, 94-101). Freshdesk vanity domains are a gap, see F16. |
| Inline image URL written into Freshworks HTML (/helpdesk/attachments/`<id>`) | supported | supported | platform-agnostic-mocks | Same path for both products (freshClient.ts:89-92); live-verified on Freshdesk per docs/project-pitfalls.md:455-456. |
| Ticket tasks (Jira sub-task mirroring: list, create, update) | supported | unsupported | freshservice-only | /api/v2/tickets/`<id>`/tasks is called with no platform branch (freshClient.ts:554-597), but the Freshdesk API has no ticket tasks. The wizard and the rule API offer the feature on both platforms. See F1. |
| Rate-limit pacing from response headers and HTTP 429 Retry-After pause | supported | supported | platform-agnostic-mocks | One 'fresh' branch reads x-ratelimit-total, x-ratelimit-remaining, x-ratelimit-account-window-end-at and retry-after (src/services/queue/rateLimitPause.ts:129-148; errorClassifier.ts:104-127). Both references list the same headers; the live check was on Freshdesk only (docs/project-pitfalls.md:1755-1758). |
| Provider error body rendering and classification | supported | supported | platform-agnostic-mocks | {description, errors:[{field,message,code}]} and {code,message} are rendered by one generic extractor with missing_field and business_rules first (src/services/queue/errorClassifier.ts:38-77). Both products use this shape. |
| Same-site identity and shared rate-limit bucket for Freshworks connections | supported | supported | both | Site key is lower-cased domain plus platform (src/db/database.ts:258-262), used by findSameSiteHolder (database.ts:2104) and the pacer (src/services/sync/syncEngine.ts:86). The same domain saved with two different platform values counts as two sites. |
| Paged metadata catalogues (Link header, 5,000-entry cap, 60 s cache, stop at a paused site) | supported | supported | platform-agnostic-mocks | listAllPages accepts a wrapped or bare list and gives an empty list on 403/404 (freshClient.ts:194-211; src/services/http/metadataList.ts:20-45). |
| Freshservice workspaces (tickets outside the primary workspace) | partial | not-applicable | none | The client never sends workspace_id on list, filter or ticket_form_fields, so only the primary workspace is discovered and offered (freshClient.ts:337-339, 354-356, 381-383, 524). Documented in docs/polling.md:100. Since JFSHD-190 a Freshservice rule can name a workspace (F17); the row describes the audit date. |

### Jira → Freshworks (`jira-to-fresh`)

| Capability | Freshservice | Freshdesk | Tested on | Note |
|---|---|---|---|---|
| Create a ticket from a Jira issue (POST /api/v2/tickets, response unwrapped from {ticket:{}} or a bare object) | supported | supported | both | One path for both platforms: src/services/freshservice/freshClient.ts:284-285 (res.data.ticket \|\| res.data). Covered by src/tests/jiraFreshdesk.test.ts:5-20 and src/tests/standardFields.test.ts:10-26. |
| Requester of the created ticket (serviceAgentId as requester_id, or a mapped email / requester_id) | supported | supported | freshservice-only | src/services/freshservice/freshClient.ts:268-277, logic without a platform branch. The default requester has a unit test only for Freshservice (src/tests/standardFields.test.ts:68-82); on Freshdesk it is covered only by the live check fixture_and_link. |
| Ticket type on create (freshTicketType or a mapping into type) | partial | supported | both | Freshservice: Incident only, type is removed from the payload and Service Request is refused before the request (src/services/freshservice/freshClient.ts:21-27, 278). Freshdesk: type is sent as is (freshClient.ts:279). Tests: src/tests/standardFields.test.ts:28-40. |
| Changing the ticket type on update through a field mapping into type | unsupported | supported | freshservice-only | src/services/sync/jiraToFresh.ts:617-624: on Freshservice a differing type throws and the whole update fails, type is never written; on Freshdesk type goes into the PUT. Tested only for Freshservice (src/tests/sync.test.ts:413). |
| Subject and description: create and update (HTML from ADF, title template, creation marker) | supported | partial | platform-agnostic-mocks | src/services/sync/jiraToFresh.ts:424-435, 527-559. Freshdesk does not allow changing subject/description of outbound-email tickets and the code does not account for it. Unit tests use mocks that do not check the provider schema; the live check jira_title_update runs on both platforms. |
| Status mapping, including custom statuses (codes 2-5 and 6+) | supported | supported | platform-agnostic-mocks | src/services/sync/statusPriorityMapping.ts:4-21 works with numeric codes that are the same on both platforms; freshStatusChoices reads the choices of both forms (src/services/setup/autoMapping.ts:99). The live check jira_status_to_fresh exists for both platforms. |
| Priority mapping (1-4) | supported | supported | platform-agnostic-mocks | src/services/sync/statusPriorityMapping.ts:40-53; the codes are the same. The live check jira_priority_to_fresh runs on both platforms (scripts/test-live.mjs:18). |
| Assignee -> responder_id (userMappings, autoMapByEmail, fallback) | supported | supported | both | src/services/sync/userMapping.ts:5-26; findAgentByEmail reads both email and contact.email (src/services/freshservice/freshClient.ts:214-227). Both shapes are tested in src/tests/freshClient.test.ts:157-181. |
| Group assignment (freshGroupId to group_id) | supported | supported | both | src/services/freshservice/freshClient.ts:265; verified on Freshdesk in src/tests/jiraFreshdesk.test.ts:13 (group_id 23). |
| Department routing (freshDepartmentId to department_id) | supported | unsupported | freshservice-only | The wizard hides the field for Freshdesk (public/index.html:3074), but the API accepts the value and createTicket sends department_id without a branch (src/services/freshservice/freshClient.ts:264, src/services/sync/jiraToFresh.ts:430). Freshdesk has no such attribute. |
| Company / product (the Freshdesk counterpart of a department) | not-applicable | partial | none | No rule-level setting; only a field mapping into company_id / product_id (src/services/sync/fieldMapping.ts:8). company_id can be set on Freshdesk only with the Multiple Companies feature. No tests. |
| Top-level standard fields from a field mapping (category, sub_category, item_category, urgency, impact, workspace_id, resolution_notes) | partial | partial | platform-agnostic-mocks | classifyFreshField is not platform-aware (src/services/sync/fieldMapping.ts:2-10, 13-19): on Freshdesk these keys go top-level and are rejected as invalid_field. A Freshdesk test even expects a top-level category (src/tests/jiraFreshdesk.test.ts:12). Corrected by the verifier: partial on both platforms, because there is no platform check in either direction (company_id and product_id go top-level on Freshservice and are rejected there) and the picker stores raw catalogue names (src/services/sync/fieldMapping.ts:2-10). |
| Custom fields (custom_fields, including the explicit custom_fields. prefix) | supported | supported | platform-agnostic-mocks | src/services/sync/fieldMappers.ts:281-316, src/services/freshservice/freshClient.ts:280-282 and 312-314. Verified on mocks (src/tests/standardFields.test.ts:42-58, src/tests/typedJiraFieldSync.test.ts). |
| Clearing a text / paragraph custom field ('' instead of null) | unknown | supported | platform-agnostic-mocks | src/services/sync/ruleMapping.ts:65-83 applies to both platforms, but it was verified only on a Freshdesk sandbox (docs/project-pitfalls.md section 9, lines 860-863). Whether Freshservice accepts '' and whether the field names match ticket_form_fields was not checked. |
| Jira user in a mapped field to a Freshworks agent id | supported | supported | platform-agnostic-mocks | src/services/sync/ruleMapping.ts:52-56, src/services/sync/fieldMappers.ts:271-295; a field without an agent is skipped with a SKIPPED log entry. Tests use mocks (src/tests/typedJiraFieldSync.test.ts). |
| Jira labels to tags (merge, labelTagFilter, keeping foreign tags) | supported | supported | platform-agnostic-mocks | src/services/sync/jiraToFresh.ts:597-612; current tags are read through include=tags on Freshservice and by default on Freshdesk (src/services/freshservice/freshClient.ts:229-236, test src/tests/freshClient.test.ts:433-441). The 32-character tag limit of Freshdesk is not accounted for. |
| Resolve / close fields (freshResolveFields) | supported | partial | platform-agnostic-mocks | src/services/sync/freshResolveFields.ts:14-48: custom fields work on both platforms; the standard resolution_notes (placeholder in the UI, public/index.html:4000) exists only in Freshservice. |
| Bypass mandatory fields on resolve / close | supported | unsupported | both | src/services/freshservice/freshClient.ts:323-326 sends bypass_mandatory only on Freshservice; on Freshdesk the flag is silently ignored. Both cases are in src/tests/freshResolveFields.test.ts:150-160. |
| Jira sub-task to ticket task (create, update title and status) | supported | unsupported | platform-agnostic-mocks | src/services/sync/subtaskSync.ts:352-361 and src/services/freshservice/freshClient.ts:554-597 call /api/v2/tickets/{id}/tasks without a platform branch; Freshdesk has no such endpoint. The tests (src/tests/taskSync.test.ts, src/tests/sideEffectRecovery.test.ts) use Freshservice-shaped responses. |
| Recovery after an uncertain creation (creation marker plus ticket scan) | partial | supported | platform-agnostic-mocks | src/services/sync/creationRecovery.ts:46-82. Freshservice: the listing covers only the primary workspace. Freshdesk: the listing has no description, so every candidate is read again with a separate GET (lines 68-69). Since JFSHD-190 a Freshservice rule can name a workspace (F17); the row describes the audit date. |
| Operator reject of an uncertain creation (marker search) | partial | supported | both | src/services/sync/creationIntentService.ts:213-217: on Freshservice a scan without a match always gives searchIncomplete and needs a second confirmation; on Freshdesk an empty scan in created_at order is enough. Tests for both platforms: src/tests/creationIntentApi.test.ts. |
| Operator resolve of an uncertain creation (marker check in the ticket) | supported | supported | platform-agnostic-mocks | src/services/sync/creationIntentService.ts:55-59: getTicket and a marker search in description / description_text, the same on both platforms. |
| Removing the creation marker from the description after the link is created | supported | supported | platform-agnostic-mocks | src/services/sync/handlerSteps.ts:246-278: GET of the ticket and PUT of the description; both platforms return description in a single-ticket GET. |
| Link fields: Jira key in a ticket custom field, Jira URL in a custom field, ticket id in Jira | supported | supported | platform-agnostic-mocks | src/services/sync/handlerSteps.ts:190-230, src/services/sync/ruleMapping.ts:58-60, src/services/sync/jiraToFresh.ts:632-639; written through custom_fields on both platforms. |
| Jira remote link to the ticket | supported | supported | both | The URL depends on the platform (src/services/freshservice/freshClient.ts:49-52, test src/tests/freshClient.test.ts:27), but application.type and the favicon always belong to Freshservice (src/services/jira/jiraClient.ts:393, 398). |
| Pairing note in the ticket (private note) | supported | supported | platform-agnostic-mocks | src/services/sync/handlerSteps.ts:122-132, src/services/freshservice/freshClient.ts:393-412 (unwraps {conversation:{}} or a bare object). |
| LAST_WINS conflict policy (reading updated_at and the fields of the target ticket) | supported | supported | platform-agnostic-mocks | src/services/sync/jiraToFresh.ts:373-387: getTicket and a comparison with the snapshot, no platform branch. |
| Rule preview for Jira to Freshworks | partial | supported | platform-agnostic-mocks | src/services/sync/rulePreview.ts:151 passes the platform to buildJiraToFreshCreateInput. Corrected by the verifier: Freshservice is partial, because on update the preview shows a mapped `type` as a change (changes: true) while the real sync throws or removes it, and on create it lists `type` although the client removes it from the POST (src/services/sync/rulePreview.ts:159-166, src/services/sync/jiraToFresh.ts:617-624). |
| Ticket source on create | supported | supported | none | source is not sent (the provider default 2 = Portal on both); a mapping into the standard field source is possible (src/services/sync/fieldMapping.ts:7), but the codes differ between the platforms. No tests. |

### Freshworks → Jira and polling (`fresh-to-jira-polling`)

| Capability | Freshservice | Freshdesk | Tested on | Note |
|---|---|---|---|---|
| Incremental discovery: GET /api/v2/tickets?updated_since (response envelope, per_page=30, short page ends the scan) | supported | supported | both | A single getUpdatedTickets method accepts both {tickets:[]} (Freshservice) and a bare array (Freshdesk) and fails on any other shape (src/services/freshservice/freshClient.ts:335-343); the loop is in src/services/polling/pollingService.ts:231-261. Without updated_since both platforms return only 30 days, so the filter is mandatory on both. |
| Discovery page order and resilience to changes during a scan | partial | partial | platform-agnostic-mocks | Freshdesk: order_by=updated_at asc, so a ticket updated during the scan moves to the end and shifts the following ones (src/services/freshservice/freshClient.ts:336-339). Freshservice: only order_type=asc, the sort key is not described in the reference; no test covers the shift on either platform. |
| Page limit and checkpoint advance on a truncated scan | partial | partial | both | Freshdesk: on page 301 the checkpoint is set to the updated_at of the last ticket and the loop repeats at once; Freshservice: no such path, only an error at 10,000 pages (src/services/polling/pollingService.ts:233-245). Tests: src/tests/polling.test.ts:134,164,177. Corrected by the verifier: on Freshdesk the partial cursor is reachable only within the 120 s budget (about 150 listing calls per minute), so Enterprise or an add-on; otherwise a 429 or the budget restarts from page 1. |
| 120 s budget per direction and a large catch-up (after downtime, a weekend, a pause) | partial | partial | platform-agnostic-mocks | Budget exhaustion or a 429 keeps the checkpoint and the next cycle reads from page 1 again (src/services/polling/pollingService.ts:16,169-172,287-306); neither platform has partial progress on the budget. The budget test src/tests/pollingRobustness.test.ts:98 uses mocks. |
| Discovery coverage of all tickets of the account (workspaces) | partial | supported | none | The request does not pass workspace_id (src/services/freshservice/freshClient.ts:337-339), so Freshservice returns only the primary workspace; Freshdesk has no workspaces. Documented in docs/polling.md:100. Since JFSHD-190 a Freshservice rule can name a workspace (F17); the row describes the audit date. |
| Deleted / spam tickets do not reach discovery | supported | supported | none | This is the provider default on both platforms (confirmed in both references); the code does not send filter=deleted/spam (src/services/freshservice/freshClient.ts:337-339). No unit test for this specifically. |
| Routing of new tickets by type | supported | supported | both | matchesFreshNewItem compares ticket.type case-insensitively (src/services/sync/freshRouting.ts:4-9). Freshservice: Incident / Service Request (src/tests/jiraFreshservice.test.ts:24); Freshdesk: any type, for example Question (src/tests/jiraFreshdesk.test.ts:22). |
| Routing of new tickets by department (rule.freshDepartmentId) | supported | not-applicable | freshservice-only | src/services/sync/freshRouting.ts:7 compares ticket.department_id; Freshdesk has no such field, getDepartments returns [] (src/services/freshservice/freshClient.ts:176-180) and the UI hides the selector (public/index.html:3074). There is no rule-level counterpart by company_id / product_id. |
| Routing of new tickets by group_id | supported | supported | platform-agnostic-mocks | src/services/sync/freshRouting.ts:8; group_id is present in the listings of both platforms. src/tests/polling.test.ts:87 runs it on mocks with a Freshservice config. |
| Full read of the ticket before processing (GET /tickets/{id}) | supported | supported | both | POLL_SYNC carries only the id and the handler always re-reads the ticket (src/services/sync/freshToJira.ts:87-91); getTicket unwraps {ticket:{}} and sends include=conversations,tags for Freshservice and include=conversations for Freshdesk (src/services/freshservice/freshClient.ts:229-237). Test src/tests/freshClient.test.ts:434. |
| Ticket tags (tags to labels, filters by tags) | supported | supported | both | Freshservice returns tags only with include=tags, Freshdesk by default; the branch is in src/services/freshservice/freshClient.ts:232-233. The merge with labels in src/services/sync/freshToJira.ts:843-859 is platform-independent. |
| Base fields subject / description / status / priority / responder_id to Jira | supported | supported | platform-agnostic-mocks | Read the same way from both platforms (linkSnapshots.ts:97-119, src/services/sync/ruleMapping.ts:137-154); description comes from description with description_text as the fallback. Most handler tests use a Freshservice config (src/tests/helpers/connections.ts:8); Freshdesk only in src/tests/jiraFreshdesk.test.ts. |
| Fresh to Jira status without an explicit statusMappings | supported | partial | platform-agnostic-mocks | The default covers only 2-5 (src/services/sync/statusPriorityMapping.ts:23-38); the built-in Freshdesk statuses 6 and 7 without an explicit mapping give no Jira transition. With an explicit mapping the behaviour is the same. |
| Assignee from responder_id through userSync.userMappings | supported | supported | platform-agnostic-mocks | resolveFreshAgentToJiraUser looks up only by freshUserId (src/services/sync/userMapping.ts:80-93); neither platform has a lookup of the Jira user by the agent's e-mail in this direction. The agent list in the UI understands the nested Freshdesk contact (src/web/parts/wizard/metadata.ts:51-61). |
| ITSM fields as a mapping / filter source (urgency, impact, category, sub_category, item_category, department_id, workspace_id) | supported | not-applicable | freshservice-only | Read by the generic extractFieldValue (src/services/sync/fieldMappers.ts:101-147); a Freshdesk ticket has no such keys, the value is undefined and the field is simply not written, with no log entry. |
| Freshdesk-only fields as a source (company_id, product_id) | not-applicable | supported | none | Read by the same extractFieldValue as raw ids; the filter picker substitutes company to company_id and product to product_id (src/web/parts/wizard/mappings.ts:141). No unit tests with these fields. |
| Converting ids to names (group, department / company, requester, agent) for Jira | unsupported | unsupported | none | In the Fresh to Jira direction the catalogues are not read: the raw numeric id goes to Jira unless a valueMapping exists (src/services/sync/fieldMappers.ts:342-369); include=requester/department/company is not requested (src/services/freshservice/freshClient.ts:233). Parity holds: absent on both. |
| due_by / fr_due_by and custom fields shaped to the Jira field schema | supported | supported | platform-agnostic-mocks | shapeJiraFieldValue does not depend on the platform (jiraFieldShaping.ts:143-186). Typed fields were live-checked only on Freshdesk: docs/project-pitfalls.md:883-884 states that Freshservice was not checked. |
| Trigger filters on Fresh tickets (all / newItems / synced, groups, status through statusMappings) | supported | supported | platform-agnostic-mocks | Evaluated on the full ticket after the re-read (src/services/sync/freshToJira.ts:207-231, triggerFilters.ts:87-127), with raw values (ids, codes). The picker reduces the form field names of both platforms to JSON keys (src/web/parts/wizard/mappings.ts:141). |
| Anti-loop: snapshot, checksum, mapping signatures | supported | supported | platform-agnostic-mocks | buildFreshBaseline and the comparison in src/services/sync/freshToJira.ts:256,340-349 use only fields that exist on both platforms (subject, description, status, priority, responder_id, updated_at). |
| Conflict policies LAST_WINS / JIRA_WINS / FRESH_WINS | supported | supported | platform-agnostic-mocks | ticket.updated_at is compared with updated in Jira (src/services/sync/freshToJira.ts:247,322-325,393-425); the time format is the same on both platforms. |
| Creating a Jira issue from a ticket, creation intent and marker recovery | supported | supported | both | The create branch in src/services/sync/freshToJira.ts:431-697 has no platform branching; the marker is searched on the Jira side. Creation from a Freshdesk ticket is checked by src/tests/jiraFreshdesk.test.ts:22, from a Freshservice ticket by src/tests/jiraFreshservice.test.ts:24. |
| Jira status transitions (transition fields, paths, post-create resume) | supported | supported | platform-agnostic-mocks | jiraTransitions.ts consumes only the Jira status name and the ticket id ({{freshId}}) and does not depend on the platform (src/services/sync/freshToJira.ts:729-740). |
| Writing back into the ticket on linking (Jira key, Jira link in a custom field, pairing note) | partial | supported | platform-agnostic-mocks | The write is the same (src/services/sync/handlerSteps.ts:190-236, src/services/sync/freshToJira.ts:1002-1013), but the field suggestions in the wizard are filtered by the cf_ prefix (src/web/parts/wizard/mappings.ts:127-130), which Freshservice custom fields do not have; the key must be typed manually there. |
| Ticket URL for the remote link and the pairing comment | supported | supported | both | buildFreshTicketUrl: /a/tickets/{id} for Freshdesk, /helpdesk/tickets/{id} for Freshservice (src/services/freshservice/freshClient.ts:49-52). Test src/tests/freshClient.test.ts:31. |
| Linked-record sweeps (active / closed groups) | supported | supported | platform-agnostic-mocks | The group is derived from the link without a provider call: status 4/5 or freshClosedStatuses (linkSnapshots.ts:42-48, src/services/polling/pollingService.ts:270-279). For very old closed pairs on Freshdesk there is a risk of archived tickets, see the findings. |
| 404 to the missingRemote mark and its removal | supported | partial | platform-agnostic-mocks | Any 404 in a job marks the pair as Record missing and removes it from the sweeps (src/services/queue/queueWorker.ts:392-409). On Freshdesk the nonexistent tasks endpoint also gives a 404, so the mark can be false. |
| Fresh ticket tasks to Jira sub-tasks (called from the Fresh to Jira handler) | partial | unsupported | freshservice-only | syncFreshResources adds the tasks step without a platform check (src/services/sync/syncEngine.ts:251-253), getTasks calls /api/v2/tickets/{id}/tasks (src/services/freshservice/freshClient.ts:587-597). Freshdesk has no such resource; src/tests/taskSync.test.ts does not mention Freshdesk. Corrected by the verifier: on Freshservice a task in status 4 (Blocked) fails the tasks step on every pass. |
| A deleted (trash) or spam ticket that is already linked | partial | partial | platform-agnostic-mocks | Changed after the audit (JFSHD-114): the Freshworks → Jira handler treats `deleted: true` on a linked ticket as a 404 and marks the pair ([Sync Engine §20](sync-engine.md#marking-a-pair)). On the audit date: the handler does not look at ticket.deleted / ticket.spam and keeps syncing such a ticket through the sweeps; deleted is checked only by the probe after missingRemote (src/services/sync/syncEngine.ts:330-339). The behaviour is the same on both platforms; merged tickets are not handled separately anywhere. |
| Poll Now, operating schedule, maintenance pause, site pause after a 429 in discovery | supported | supported | platform-agnostic-mocks | The logic in src/services/polling/pollingService.ts:90-96,161-186,287-306 has no platform branches apart from the page limit. Tests src/tests/pollNow.test.ts and src/tests/pollingRobustness.test.ts use mocks. |
| Manual sync / resync of one pair from the Fresh side, lock keys | supported | supported | platform-agnostic-mocks | Keys link:ID and fresh:CONNECTION_ID:ID (src/services/sync/freshToJira.ts:84-95), resyncLink reads the ticket with the same getTicket (src/services/sync/syncEngine.ts:346-395); the platform is never considered. |

### Comments, attachments and inline images (`comments-media`)

| Capability | Freshservice | Freshdesk | Tested on | Note |
|---|---|---|---|---|
| Jira public comment → Freshworks public note | supported | supported | platform-agnostic-mocks | One POST /api/v2/tickets/{id}/notes request with private=false on both platforms, no platform branch: src/services/sync/commentSync.ts:256, src/services/freshservice/freshClient.ts:393-412. |
| Jira internal comment → Freshworks private note (syncInternalNotes) | supported | supported | platform-agnostic-mocks | Visibility is computed by isJiraCommentInternal, the platform has no effect: src/services/sync/commentSync.ts:438-444. |
| Freshworks private note → internal Jira comment | supported | supported | platform-agnostic-mocks | conv.private !== false counts as private; both APIs return a boolean private: src/services/sync/commentSync.ts:316,384-388. |
| Freshworks public note, agent reply, incoming customer reply, forward → Jira comment | supported | supported | platform-agnostic-mocks | There is no filter by source/incoming: every conversation is copied, visibility only by private (src/services/sync/commentSync.ts:384-388). The source code sets differ between the platforms and real kinds are not modelled in tests. |
| Jira comment to a Freshworks reply (email to the requester) | unsupported | unsupported | none | The engine creates only notes (addNote / addAttachmentAsNote); the reply endpoint is not called anywhere: src/services/freshservice/freshClient.ts:393-412. |
| Bot-author filtering (conv.user_id === serviceAgentId) | supported | supported | platform-agnostic-mocks | serviceAgentId is taken from /api/v2/agents/me in both envelopes (src/services/freshservice/freshClient.ts:130-132, src/routes/api.ts:839); the filter is in src/services/sync/commentSync.ts:385 and src/services/sync/attachmentSync.ts:109. Corrected by the verifier: supported with a caveat on Freshservice, because /agents/me is not documented in the official Freshservice reference; if it is unavailable, serviceAgentId must be entered manually and the bot filter then rests on markers only. |
| Marker signatures and the pairing note (anti-loop, marker-based recovery) | supported | supported | platform-agnostic-mocks | The marker is searched in body and body_text (src/services/sync/commentSync.ts:253-254,386; src/services/sync/inlineImageService.ts:95-98); src/services/sync/pairingEvidence.ts:82-108 reads both texts, so the Freshdesk serialisation (div, br) does not interfere. |
| Author name in the Jira comment header (from_email, then agent, then requester/contact) | supported | supported | freshservice-only | The only platform branch of the area in the client: Freshdesk asks /contacts/{id} and reads agent.contact.name (src/services/freshservice/freshClient.ts:423-432). A unit test exists only for Freshservice (src/tests/freshClient.test.ts:482-501). |
| Comment header templates (commentHeaderTemplates) | supported | supported | platform-agnostic-mocks | renderCommentHeader does not depend on the platform: src/services/sync/commentSync.ts:404-413. |
| Edit propagation Jira comment → Freshworks note (updateNote) | supported | supported | both | PUT /api/v2/conversations/{id} on both; both references allow editing only public/private notes, and the engine creates only notes (src/services/freshservice/freshClient.ts:455-465). The {conversation} envelope is unwrapped. |
| Edit propagation Freshworks note → Jira comment | supported | supported | platform-agnostic-mocks | An md5 of body_text is compared (src/services/sync/commentSync.ts:27-34,321-349); replies are not edited on either platform, so there is no difference. |
| Deleting a comment and changing its visibility | unsupported | unsupported | platform-agnostic-mocks | Deliberately not propagated on either platform (src/services/sync/commentSync.ts:148,322; docs/sync-engine.md section 9, Edit propagation). |
| Conversation pagination | supported | supported | both | A separate /tickets/{id}/conversations endpoint, per_page=30, up to 100 pages, both envelopes (src/services/freshservice/freshClient.ts:467-481). include=conversations (at most 10 on Freshdesk) is not used for sync. |
| Inline image of a Jira comment to a file on the note plus <img src=/helpdesk/attachments/`<id>`> | unknown | supported | both | The same code and URL on both (src/services/freshservice/freshClient.ts:89-92, src/services/sync/commentSync.ts:495-517). A dated live confirmation of the URL exists only for Freshdesk (docs/project-pitfalls.md:455-457). Corrected by the verifier: on Freshservice only the delivery of the file to the note is verified; storing and displaying the `<img>` is not. |
| An image added by editing a comment is appended to the same note (multipart PUT) | supported | supported | both | No capability gate; verified live on both sandboxes on 2026-11-26 (docs/project-pitfalls.md:488-489); src/services/sync/commentSync.ts:166-235. |
| A rejected upload (400/413/422) leaves a placeholder; auto-release of the reservation after 5 minutes | supported | supported | freshdesk-only | The code has no platform branch (src/services/sync/commentSync.ts:16-19,189-225), although the constants and docs call this Freshdesk behaviour; tests of these branches run only with the freshdesk fixture (src/tests/freshInlineImages.test.ts:350-787). |
| Jira attachments to Freshworks (private note with a file) | supported | partial | platform-agnostic-mocks | The same multipart POST (src/services/sync/attachmentSync.ts:344-379, src/services/freshservice/freshClient.ts:483-500), but the reference gives a total ticket attachment limit of 20 MB on Freshdesk against 40 MB on Freshservice; an overrun fails on every pass. Fixed by JFSHD-192: the limit is per note (25 MB measured on Freshdesk), and an over-limit file is skipped once (Project Pitfalls §44). |
| Freshworks attachments (ticket + conversations) → Jira | partial | supported | platform-agnostic-mocks | src/services/sync/attachmentSync.ts:91-172 is the same; the own download limit of 25 MiB (src/services/http/attachmentDownloader.ts:7) is below the 40 MB of Freshservice, so files of 25-40 MB are not transferred; on Freshdesk the provider limit of 20 MB is below the cap. JFSHD-192: such a file is now skipped once with a SKIPPED entry, and the Freshdesk limit measured live is 25 MB per note (Project Pitfalls §44). |
| Authorisation and kinds of download URL | supported | supported | both | A deliberate difference: a credentialed GET /api/v2/attachments/`<id>` only for Freshservice, Freshdesk downloads only signed external URLs without the key (src/services/http/attachmentDownloader.ts:61-85). |
| Attachment host allowlist by region / data centre | partial | partial | both | The lists were compiled from observations of one tenant per platform (src/services/http/attachmentDownloader.ts:35-54); a new region gives Attachment host rejected until a manual addition (docs/project-pitfalls.md:651). |
| syncOnlyPublicAttachments (filter of internal Jira attachments) | supported | supported | platform-agnostic-mocks | The logic is entirely on the Jira side: src/services/sync/attachmentSync.ts:235-302,318-330. |
| Files of private / bot / pairing conversations do not go to Jira without syncInternalNotes | supported | supported | platform-agnostic-mocks | src/services/sync/attachmentSync.ts:104-119; the exclusion takes precedence when the same id is also in ticket.attachments (Freshservice may show a note's file at ticket level). |
| Conversation inline images with provider metadata (data-id or attachment_url) to Jira media | supported | supported | both | src/services/sync/inlineImageService.ts:186-249; metadata tests on a Freshservice URL (src/tests/inlineAttachmentMetadata.test.ts), the comment pipeline on a Freshdesk URL (src/tests/inlineMediaComments.test.ts:135,158). |
| Native editor inline images (/inline/attachment?token=JWT) to Jira | unknown | supported | freshdesk-only | The redirect chain through the tenant origin was verified live only on Freshdesk (docs/project-pitfalls.md:629-640); for Freshservice the docs state outright that it was not verified (docs/external-integrations.md:625-630). |
| An unverified or rejected image becomes [Image omitted], the note/description is not blocked | supported | supported | both | src/services/sync/inlineImageService.ts:203-226; src/tests/descriptionRejectedImages.test.ts:197 runs both platforms with the real download policy. |
| Jira description images to the Freshworks description (`<img>` with an attachment page URL) | unknown | supported | both | src/services/sync/descriptionImageSync.ts:300-389 is the same on both; a live check is recorded only for Freshdesk (docs/live-testing.md:49), and the runner also accepts attachment_only (scripts/live-media-checks.mjs:86). Corrected by the verifier: on Freshservice the result may be only an attachment in a note without inline display. |
| Freshworks description images to Jira media and silence on resync (echo detection) | supported | supported | both | restoreTransferredImages / registryTiedCopy (src/services/sync/descriptionImageSync.ts:118-291); tests on both (resyncTransferredImage, jiraOriginImageResync), live only on Freshdesk (docs/project-pitfalls.md:337-342). |
| Dedup registry (inline:sha, inline:id, regular:sha) | supported | supported | platform-agnostic-mocks | Keys derive from the content hash and the provider id, the platform has no effect: src/services/sync/attachmentSync.ts:44-89. |
| Crash recovery of side effects (reservation plus marker search) | supported | supported | platform-agnostic-mocks | deliverSideEffect does not depend on the platform: src/services/sync/sideEffectRecovery.ts:35-75. |
| Recovery of an interrupted embed: comparing the note body after provider serialisation | unknown | supported | freshdesk-only | equivalentFreshNoteBodies models only the Freshdesk serialiser (p to div, br), src/services/sync/commentSync.ts:471-492; tests only with freshdeskSerialize (src/tests/freshInlineImages.test.ts:152-188). |
| Manual link: snapshot of existing comments and attachments (not copied) | supported | partial | platform-agnostic-mocks | src/services/sync/manualLinkService.ts:190-198 takes ticket.attachments and the attachments of all conversations through the same client methods. Corrected by the verifier: on a Freshdesk rule with subtaskSync enabled the snapshot also calls freshClient.getTasks, gets a 404 and manual link returns 502, so it works only with subtaskSync off. |
| Reconcile links: pairing evidence from private bot notes | supported | supported | platform-agnostic-mocks | pairingEvidence.ts:93-108; the test runs wrapped-div body and body_text with and without line breaks (src/tests/pairingEvidence.test.ts:36-50), with no platform specifics. |
| Conversations of archived tickets | not-applicable | unsupported | none | Freshdesk has a separate endpoint /api/v2/tickets/archived/{id}/conversations; the client calls only /tickets/{id}/conversations (src/services/freshservice/freshClient.ts:472). |
| Requester visibility on the portal of images and files transferred from Jira | unknown | unknown | none | Files always sit in a private note and the `<img>` points to /helpdesk/attachments/`<id>`, which is accessible only after sign-in; docs/project-pitfalls.md section 4 asks for a live check, and no check is recorded for either platform. |

### Migration, reconcile, manual link, import/export, preview (`migration-recovery`)

| Capability | Freshservice | Freshdesk | Tested on | Note |
|---|---|---|---|---|
| Historical migration Jira -> Freshworks (JQL listing, one handler run per issue) | supported | supported | platform-agnostic-mocks | Listing is Jira-only (src/services/migration/migrationEngine.ts:454-605); each item goes through the shared handleJiraEvent, so platform differences are those of the create/update handler, not of the migration loop. |
| Historical migration Freshworks -> Jira, default scope (no query) | partial | partial | both | Both call GET /tickets?updated_since=1970...&per_page=30 (src/services/freshservice/freshClient.ts:350-360). Freshservice returns only the primary workspace; Freshdesk throws at page 301, i.e. after 9,000 tickets, and the run ends FAILED. Since JFSHD-190 a Freshservice rule can name a workspace (F17); the row describes the audit date. |
| Historical migration Freshworks -> Jira scoped by the rule's department (default query department_id:N) | partial | unsupported | freshservice-only | freshClient.ts:363-375 sends department_id to either platform and migrationEngine.ts:47-55 throws when a ticket has no department_id property, which is every Freshdesk ticket. Only Freshservice tickets are used in the scope tests (src/tests/queueMigration.test.ts:231-287). Corrected by the verifier: Freshservice is partial (unproven), because department_id goes as a list query parameter that is not among the documented Freshservice list filters, so the path works only if the unknown parameter is ignored, and it was checked on mocks only (src/services/freshservice/freshClient.ts:369-371, src/services/migration/migrationEngine.ts:46). |
| Historical migration Freshworks -> Jira with a custom filter expression | supported | partial | both | Freshservice /tickets/filter vs Freshdesk /search/tickets (freshClient.ts:378-390). Freshdesk is refused above 300 results or page 10; Freshservice has no cap in code or in its reference. Field sets differ (no type/department_id on Freshservice; cf_ prefix on Freshdesk). |
| Migration dry run (count and first 10 records) | supported | partial | platform-agnostic-mocks | Same loop for both, count capped at 100 pages with totalCapped (migrationEngine.ts:139-163); the Freshdesk 300-result refusal is mapped to HTTP 400 (migrationEngine.ts:39-44). Corrected by the verifier: Freshdesk is partial, because the dry run cannot count a custom expression above 300 results (400) and fails for a rule with a stored freshDepartmentId, and the default-scope counter is cut at 100 pages on both platforms (src/services/freshservice/freshClient.ts:379,389, src/services/migration/migrationEngine.ts:139-163). |
| Migration completeness checks (incomplete result set, short page, total) | supported | supported | both | Shared logic on fetched vs total (migrationEngine.ts:610-705); the envelope difference ({tickets}/{results}/bare array) is handled in the client (freshClient.ts:357, 384). |
| Migration retries, per-site 429 pause, cancel (CANCELLING), maintenance pause | supported | supported | platform-agnostic-mocks | No platform branch (migrationEngine.ts:381-438, 762-780). |
| Reconcile links: Freshworks candidate scan (tickets updated in the window) | partial | supported | both | getUpdatedTickets for both (src/services/migration/linkReconciler.ts:213-244). Freshdesk stops at 300 pages but names the updated_at to resume from; Freshservice allows 10,000 pages, must restart from the window start and sees only the primary workspace. Since JFSHD-190 a Freshservice rule can name a workspace (F17); the row describes the audit date. |
| Reconcile links: proof by pairing token (private note by the bot agent) | supported | supported | platform-agnostic-mocks | Reads conv.private, conv.user_id, body_text/body with no platform branch (src/services/sync/pairingEvidence.ts:100-116). Docs say the template was never verified on a live account of either platform (docs/project-pitfalls.md:1195). |
| Reconcile links: proof by cross-reference fields | supported | supported | platform-agnostic-mocks | ticket.custom_fields[`<key>`] vs the Jira field (pairingEvidence.ts:134-138); no platform branch. |
| Reconcile links: linking a proven pair when the rule has sub-task sync enabled | supported | unsupported | freshservice-only | linkPair calls ManualLinkService.link (linkReconciler.ts:465-469), which lists ticket tasks (src/services/sync/manualLinkService.ts:190-194); on Freshdesk that read fails and the pair is reported as ERROR. Freshdesk status inferred from code and the assumption that Freshdesk has no ticket tasks API; no test. |
| Manual link of an existing issue and ticket (rule without sub-task sync) | supported | supported | freshservice-only | getTicket + getConversations + ticket/conversation attachments, no platform branch (manualLinkService.ts:119-201). The suites use only the default freshservice config (src/tests/helpers/connections.ts:8). |
| Manual link on a rule with sub-task sync enabled (mirror inventory) | supported | unsupported | freshservice-only | freshClient.getTasks is called whenever subtaskSync mirrors a side (manualLinkService.ts:182-194); a failed read answers 502 (manualLinkService.ts:215-217). Freshdesk status inferred, not tested. |
| Manual link artifacts (Jira remote link to the agent UI, pairing note, key field) | supported | supported | both | The URL is built per platform (freshClient.ts:49-52); the Freshdesk /a/tickets/`<id>` form is asserted in src/tests/apiMigrationLinks.test.ts:598-644. |
| Unlink a pair (optionally suppress re-discovery) | supported | supported | platform-agnostic-mocks | No remote call at all (manualLinkService.ts:276-289). |
| Manual push / resync of one pair | supported | supported | platform-agnostic-mocks | The routes only enqueue a job (src/routes/api.ts:2123, 2379); what the job does on each platform belongs to the handler areas. |
| Automatic lookup of a ticket by creation marker after an uncertain create (Jira -> Freshworks) | partial | partial | platform-agnostic-mocks | Same scan for both (src/services/sync/creationRecovery.ts:46-82). Freshdesk needs one getTicket per listed ticket because its listing has no description; Freshservice sees only the primary workspace. Since JFSHD-190 a Freshservice rule can name a workspace (F17); the row describes the audit date. |
| Resolve an uncertain creation by naming the created ticket | supported | supported | freshservice-only | getTicket and a marker check on description/description_text (src/services/sync/creationIntentService.ts:55-60); both platforms return the description on a single-ticket read. |
| Reject an uncertain creation after an automatic marker search | partial | supported | both | On Freshservice a scan without a match always answers searchIncomplete, so a second confirmation is required (creationIntentService.ts:213-217). Freshdesk scans by created_at and can authorise the reject. |
| Reject with markerSearchedManually (second confirmation) | supported | supported | both | The search is skipped, no provider call (creationIntentService.ts:123-128). |
| Rule preview Jira -> Freshworks for a real issue (create and update) | partial | partial | freshservice-only | The platform is passed to the shared create builder for the ticket-type check (src/services/sync/rulePreview.ts:150-151). The preview lists department_id and type as proposed fields on any platform (rulePreview.ts:158-162). Corrected by the verifier: partial on both platforms, because the preview shows `type` as proposed on Freshservice, where createTicket removes it, and `department_id` on Freshdesk when a value is stored (src/services/sync/rulePreview.ts:158-162, src/services/freshservice/freshClient.ts:278). |
| Rule preview Freshworks -> Jira for a real ticket | supported | supported | freshservice-only | getTicket plus the shared scope check matchesFreshNewItem (rulePreview.ts:229-246); no platform branch. |
| Preview of an unsaved rule draft | supported | supported | freshservice-only | Same previewRule with clients built from the draft's connections (src/routes/api.ts:1810-1821). |
| External configuration import | supported | unknown | freshservice-only | The importer has no platform input (src/services/migration/externalConfigImporter.ts:109-469). Its only fixture is Freshservice-shaped (types Incident / Service Request, field thirdparty_ticket_id). |
| Rule export / import in the hub's own format, same platform | supported | supported | platform-agnostic-mocks | Pure JSON transfer; imported rules arrive disabled and without connections (src/routes/api.ts:1468-1494). |
| Moving a rule between connections of different platforms (import, apply, first connection assignment) | partial | partial | none | The export carries no platform and the save guard checks only the ticket type (src/routes/api.ts:1553-1556). Freshservice-only settings (freshDepartmentId, subtaskSync) survive on a Freshdesk rule. |
| Declarative apply and its dry run | supported | supported | platform-agnostic-mocks | Matches by slug and connection name and type, never by platform (src/routes/api.ts:1616-1656). |
| Rule and migration scope by organisational unit (Freshservice department / Freshdesk company) | supported | unsupported | freshservice-only | Scope is ticket type, department and group only (src/services/sync/freshRouting.ts:4-9); the wizard hides Department on Freshdesk (public/index.html:3074) and there is no company_id counterpart. |
| Synced-links list with a ticket URL in the agent UI | supported | supported | both | buildFreshTicketUrl branches on the platform (freshClient.ts:49-52). |
| Migration form: filter expression hint | partial | partial | none | One placeholder for both platforms, updated_since=2024-01-01T00:00:00Z (public/index.html:1777), which neither filter endpoint accepts and which docs/migration.md:101 says is not parsed. |

### Connections, API, rule editor, setup, health (`setup-ui-api`)

| Capability | Freshservice | Freshdesk | Tested on | Note |
|---|---|---|---|---|
| Create / edit a Freshworks connection with a platform choice | supported | supported | both | src/routes/api.ts:325 accepts 'freshservice' or 'freshdesk' (default 'freshservice'); form at public/index.html:4798-4808. Changing the domain or the platform requires re-entering the API key (src/routes/api.ts:939-943). |
| Checking that platform and domain match when a connection is saved | partial | partial | none | src/routes/api.ts:255-267 allows any `*.freshservice.com` or `*.freshdesk.com` regardless of the chosen platform; testConnection (src/services/freshservice/freshClient.ts:127-168) passes even on a mismatch. See F4. |
| Connection test and bot id auto-detection (serviceAgentId) | unknown | supported | platform-agnostic-mocks | src/services/freshservice/freshClient.ts:130 calls /api/v2/agents/me, src/routes/api.ts:839 fills in agent.id; on a 404 it falls back to ticket_form_fields / ticket_fields (freshClient.ts:141-166). The endpoint is in the Freshdesk reference and not in the Freshservice reference (unproven). Corrected by the verifier: Freshservice is unknown, because on a 404 serviceAgentId is not detected automatically and coverage is mocks only. |
| The message 'Connection works (authenticated as ...)' | supported | partial | none | src/web/parts/connections.ts:180 reads data.agent?.email; in Freshdesk the agent's e-mail is in agent.contact.email, so the name is not shown. |
| Ticket field catalogue (GET /api/fresh/metadata fields) | supported | supported | both | src/services/freshservice/freshClient.ts:522-551: Freshservice /ticket_form_fields (envelope ticket_fields, field_type), Freshdesk /ticket_fields (bare array, type); both shapes are normalised to name/label/type. |
| Status catalogue (custom statuses in the Status matrix) | supported | supported | both | src/services/setup/autoMapping.ts:102-125 reads Freshservice [{id,value}] and Freshdesk {code:[agentLabel,customerLabel]}; src/tests/autoMapping.test.ts:152-178 cover both shapes. |
| Picker ticket type | supported | supported | both | src/web/parts/wizard/metadata.ts:370-375 takes the choices of the ticket_type field (also type on Freshdesk); the 'Incident / Service Request' fallback is only for Freshservice (src/web/parts/wizard/options.ts:17-20). Tests src/tests/dashboardFreshRouting.test.ts:264-282. |
| Ticket type validation when a rule is saved | supported | partial | both | src/routes/api.ts:1553-1556 plus src/services/freshservice/freshClient.ts:21-27: on Freshservice a non-Incident type for Jira to Fresh is refused (400); on Freshdesk any string is accepted and there is only a yellow warning in the UI (public/index.html:3069-3070). |
| Routing by department (picker plus filter of new tickets) | supported | not-applicable | both | The picker is hidden on Freshdesk (public/index.html:3074), getDepartments returns [] (src/services/freshservice/freshClient.ts:176-180). But a stored freshDepartmentId on Freshdesk is neither refused nor cleared (F2). |
| Routing by company / product (the Freshdesk counterpart of a department) | not-applicable | partial | none | There is no separate picker; only a trigger filter with a numeric id through the alias company to company_id, product to product_id (src/web/parts/wizard/mappings.ts:141). |
| Routing by group (picker plus filter) | supported | supported | platform-agnostic-mocks | src/services/freshservice/freshClient.ts:183-185 /api/v2/groups with pagination, accepts both {groups:[]} and a bare array (freshClient.ts:200); a 403/404 gives an empty list without a message. |
| Agent catalogue and the User mappings picker | supported | supported | both | src/web/parts/wizard/metadata.ts:51-61 reads first_name/last_name/email (Freshservice) and contact.name/contact.email (Freshdesk); src/tests/dashboardWizardAdvanced.test.ts:166-171 has both shapes. |
| Priority matrix | supported | supported | platform-agnostic-mocks | Codes 1-4 are the same on both platforms; the logic has no platform branches (src/services/setup/autoMapping.ts:306-317). |
| Field mappings picker and value mapping options (fieldOptions) | partial | partial | both | src/services/setup/autoMapping.ts:46-81 reads choices as an array of strings, [{id,value}] or a map; for Freshdesk status this gives codes ('2','3'), for Freshservice names. Default fields in the picker have form names (ticket_type, group, agent) that the engine does not understand, equally on both platforms (src/web/parts/wizard/mappings.ts:110-115 against src/services/sync/fieldMapping.ts:2-10). Corrected by the verifier: partial on both. |
| Custom field suggestions at the Features stage (field for the Jira key / Jira link) | partial | supported | none | src/web/parts/wizard/mappings.ts:127-130 filters freshFields by the 'cf_' prefix; Freshservice custom fields do not have this prefix, so the datalist is empty. |
| Trigger filter field picker (alias of form names to ticket keys) | supported | supported | platform-agnostic-mocks | src/web/parts/wizard/mappings.ts:139-145: requester, ticket_type, group, agent, department, company, product are reduced to the JSON keys of the ticket; tags is added manually. |
| Fallback catalogues when metadata did not load | supported | partial | none | src/web/parts/wizard/catalogues.ts:25-42 contains only Freshservice fields (department_id, category, urgency, impact); on Freshdesk they are offered although such fields do not exist. |
| Rule templates | supported | partial | both | src/services/setup/ruleTemplates.ts:42-85 does not depend on the platform; 'Service request' sets the type 'Service Request', which does not exist on Freshdesk. src/tests/ruleTemplates.test.ts:45-58 checks only that save passes on both. |
| Auto-map: fields | partial | supported | both | src/services/setup/autoMapping.ts:128-130 recognises custom fields of both platforms, but the types custom_date and custom_multi_select were verified only on Freshdesk (autoMapping.ts:148-152, docs/project-pitfalls.md section 9). |
| Auto-map: statuses and priorities | supported | supported | both | src/routes/api.ts:1437 passes freshStatusChoices to suggestStatusMappings; src/tests/ruleTemplates.test.ts:106-117 checks the Freshdesk shape of status choices through the API route. |
| Subtask ⟷ task synchronization | supported | unsupported | freshservice-only | The checkbox is shown without a platform condition (public/index.html:3353-3360), the API does not refuse it (src/routes/api.ts:215); src/services/freshservice/freshClient.ts:554-597 calls /tickets/{id}/tasks, which Freshdesk does not have. |
| Bypass mandatory fields on resolve | supported | not-applicable | both | The checkbox is on both, labelled 'Freshservice only' (public/index.html:4026-4031); src/services/freshservice/freshClient.ts:323 ignores the flag on Freshdesk. Test src/tests/freshResolveFields.test.ts:156. |
| Fields on resolve / close (freshResolveFields) | supported | supported | platform-agnostic-mocks | A general mechanism (src/services/sync/freshResolveFields.ts:26-48); the placeholder 'resolution_notes' (public/index.html:4000) is a Freshservice field, on Freshdesk a custom field has to be named. |
| Custom statuses counted as closed | supported | supported | platform-agnostic-mocks | src/web/parts/wizard/options.ts:125-133 takes statuses with code 6 or higher from the connection's catalogue; src/routes/api.ts:132 accepts codes from 6 for both platforms. |
| Rule preview (dry run of one record) | supported | supported | platform-agnostic-mocks | src/services/sync/rulePreview.ts:151 passes platform to buildJiraToFreshCreateInput. The department_id and type rows are always shown (rulePreview.ts:160-161), although on Freshservice createTicket removes type (src/services/freshservice/freshClient.ts:278). |
| Error hints (Inbox, logs, queue) | supported | supported | both | src/web/errorHints.ts:74-83: the advice about Bypass mandatory is only for Freshservice; the remaining texts say 'Freshworks'. Test src/tests/dashboardErrorHints.test.ts:108. |
| Health, Inbox, metrics | supported | supported | platform-agnostic-mocks | src/services/health/healthReport.ts, inbox.ts and metrics.ts have no platform branches and do not name the product; provider in rateLimits is the connection type ('fresh'). |
| Ticket links in the dashboard (links, logs, queue, Inbox) | supported | supported | both | src/services/freshservice/freshClient.ts:49-52: /helpdesk/tickets/`<id>` against /a/tickets/`<id>`; tests src/tests/freshClient.test.ts:31-32 and src/tests/apiMigrationLinks.test.ts:644. |
| Bulk migration UI (Freshworks to Jira with a filter expression) | supported | partial | both | src/services/freshservice/freshClient.ts:377-390: Freshdesk /search/tickets is limited to 300 results, the listing to 300 pages; the UI (public/index.html:1768-1781) does not warn about the limit. The placeholder 'updated_since=...' does not work on either platform (docs/migration.md:101). |
| Export / import / declarative apply / CLI | supported | partial | platform-agnostic-mocks | The file carries no platform (src/services/migration/integrationTransfer.ts:27-38); apply checks only the ticket type through ruleSaveRefusal (src/routes/api.ts:1652), so Freshservice-only settings move to a Freshdesk connection without refusal. Corrected by the verifier: supported within one platform; moving a rule from Freshservice to Freshdesk is not checked (partial on Freshdesk). |
| Product name in the rule editor (wizardFreshName) | supported | supported | both | src/web/parts/wizard/options.ts:27-30 substitutes Freshdesk / Freshservice / Freshworks in labels; several static texts remain Freshservice (F41). |
