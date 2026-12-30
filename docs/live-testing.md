# Live Sync Testing

## Dedicated sandbox

The sandbox Sync Hub uses `127.0.0.1:3001`, `data/live-test/sync.db`, and its own provider connections and secrets. Run the commands in this guide from the repository root. If your existing `.env.live-test` already selects an enabled sandbox rule, start with [Running the live runner again](#running-the-live-runner-again).

### Initial setup

```bash
cp .env.live-test.example .env.live-test
chmod 600 .env.live-test
mkdir -p data/live-test
chmod 700 data/live-test
```

Set a dedicated `MANAGEMENT_API_TOKEN` and `SETTINGS_ENCRYPTION_KEY` in `.env.live-test`. Generate each with `openssl rand -hex 48`. Keep the profile and database out of Git and the Docker image. Give container UID `1000` write access to `data/live-test`.

```bash
docker compose -f docker-compose.live-test.yml up -d --build
```

Run this Compose file as a standalone project. It reads secrets from `.env.live-test`. Use dedicated test tenants, a separate test database, and a single Hub polling those test records.

Sign in to the dashboard at `http://127.0.0.1:3001` with the sandbox token. In **Connections**, create and test the Jira bot connection and the bot connection for the chosen Freshworks platform. Create a rule using both connections with these settings.

- `BIDIRECTIONAL`, `LAST_WINS`, and attachment sync enabled.
- Jira summary and Freshworks subject updates enabled in both directions.
- An unrestricted operating schedule: every working day on (weekends included), no holidays, no operating-hours restriction (any time zone). Use a short polling interval such as 30 seconds.
- An existing Jira project, issue type, and initial status. For Freshservice, use `Incident` or leave the ticket type empty. For Freshdesk, select a type configured on the test tenant, such as `Question` if available.
- Trigger filters the test fixtures can satisfy. See [Media test rule settings](#media-test-rule-settings) for the filters required by `--media`.

Set `LIVE_TEST_INTEGRATION_ID`, `LIVE_TEST_JIRA_URL`, `LIVE_TEST_FRESH_DOMAIN`, and `LIVE_TEST_JIRA_PROJECT_KEY` in the ignored `.env.live-test` file. Copy the Jira URL and Freshworks domain from the dashboard. The Jira bot may be an Atlassian service account with a scoped token (**Scoped API token / service account** on the connection); `LIVE_TEST_JIRA_URL` is still the site URL (`https://<site>.atlassian.net`), not the `api.atlassian.com` gateway address. Set `LIVE_TEST_FRESH_PLATFORM` to `freshdesk` or `freshservice`. The default is `freshservice`. The runner reads credentials from the sandbox database and uses the rule's connections by default. `LIVE_JIRA_CONNECTION` and `LIVE_FRESH_CONNECTION` can select them by ID or name. Use distinct rules and Jira projects or creation filters for the two platforms, and run them one at a time when sharing this sandbox.

### Running the live runner again

```bash
docker compose -f docker-compose.live-test.yml up -d --build
npm run test:live:sandbox -- --platform freshservice
npm run test:live:sandbox -- --platform freshdesk
npm run test:live:sandbox -- --keep --timeout 300   # without typed custom field mappings; see below
```

Rebuild the sandbox container before validating server code changes. The npm command separately builds the local runner dependencies. To stop the sandbox and preserve its database, use `docker compose -f docker-compose.live-test.yml down`.

Run the command that matches the configured profile. When switching platforms, update the profile's rule ID, Freshworks domain and platform, and Jira target to match the other rule. The sandbox verifies these values before creating records. Target overrides and `--manual-only` are available in the existing-Hub profile. Add `--platform freshdesk --list` or `--platform freshservice --list` to list the applicable scenarios without reading the profile or contacting providers.

Required checks cover Jira-originated pair creation, ticket type, automatic polling, updates in both directions, replay without duplicates, attachment transfer and download, and priority and status mappings. Freshservice also requires a download through its attachment API. If both test authors are configured, the comment check becomes required. A skipped required check fails the sandbox run. The `fresh_inline_metadata_download` scenario uses a real attachment with synthetic HTML. The [offline suites](testing-playbook.md#local-runs-and-ci) also cover pair creation from each Freshworks platform.

The standard attachment fixture appears as a private “Attachment from Jira” note. To verify inline description delivery, embed a visible image as a Jira ADF media node and check that Freshworks stores an `<img>` in the description, the referenced attachment bytes match, and replay leaves one upload. This check passed on the Freshdesk sandbox on 2026-11-25. Browser rendering requires a signed-in Freshdesk session.

Each report is written to `.artifacts/live-tests/<run>/run.json`. It records the selected profile, runner revision and dirty state, check outcomes, created IDs, and cleanup. The runner revision identifies the local checkout. Rebuilding the container ensures the server runs the same revision. The local lock at `.artifacts/live-tests/sandbox.lock` prevents parallel runs from this checkout. After a forced kill, confirm the recorded PID and the run's jobs have stopped before removing a stale lock.

### Attachments and inline images

```bash
npm run test:live:sandbox -- --media --keep --timeout 900
```

`--media` runs on the Freshservice and the Freshdesk sandbox and retains every test record it creates. It requires both test authors, inline image sync, and the [new-item filters](#media-test-rule-settings) configured for the test fixtures. Verify the running server includes the description-image change before comparing its results with earlier runs.

On the open test pair, the runner checks public comments with ordinary files and inline PNGs in both directions. It also checks that a private Freshworks note produces an internal Jira comment that carries its inline image, delivered like a public one: the bytes match, the Jira comment embeds the file, and replay leaves one copy. Two additional fixtures exercise creation from each provider with an image already in the source description. The runner confirms the source description through the provider API before applying its creation label or tag. After delivery it repeats sync and checks for duplicate comments, files, or links.

After that replay, each description fixture runs two forced resyncs of its pair from the side the image was transferred to, back to the source (JFSHD-104): `POST /api/integrations/<id>/links/<linkId>/resync` with `direction` `FRESH_TO_JIRA` for `jira_description_inline_on_create` and `JIRA_TO_FRESH` for `fresh_description_inline_on_create`. That is the path on which a forced Resync from Jira rewrote the source `<img>` of a Freshworks-origin pair once (JFSHD-103). The runner waits for each job and reads its log run (`GET /api/logs/runs?runId=<jobId>`). Before the first and after the second resync it reads both records: the Freshworks description HTML and the Jira description ADF must be byte-identical, and neither side may have a new comment, note or file. The replay check above compares only the fixture's files and the `inline`/`placeholder` flags, so it does not see a rewritten `<img>` that drops `data-id` but still renders (JFSHD-103). The report lists each resync (`resyncs`: `jobId`, `status`, `direction`, `triggerSource`, `updatedFields`) and what changed (`resyncChanges`).

| Code | Meaning |
|---|---|
| `RESYNC_JOB_FAILED` | A forced resync job of the pair failed. |
| `RESYNC_NOT_QUIET` | The two resyncs changed a description (`freshDescriptionExact`, `freshDescription`, `jiraDescription`), wrote one even with the same bytes (`descriptionWritten`: `description` in the `updatedFields` of a resync's log run), or added a note, comment or file (`freshNotes`, `freshAttachments`, `jiraComments`, `jiraAttachments`). |
| `RESYNC_DIRECTION_NOT_UNDER_TEST` (skipped) | A resync job did not log a forced (`MANUAL`) run in the requested direction (target to source), or logged no run at all, so the path under test was not proven. The other checks still ran. |

Read `outcome`, `bytesMatch`, and the record, comment, and attachment IDs in the report.

| Outcome | Evidence |
|---|---|
| `inline` | The bytes match and the destination body references the same file. |
| `attachment_only` | The bytes match and the runner found no verified inline image. For a Freshservice description the file may be attached to a note on the same ticket. |
| `placeholder_only` | The destination contains a text placeholder and no matching file was verified. |
| `missing` | The runner found no matching inline image, file, or placeholder. |
| `unsupported` | The provider did not accept or expose the required source format. See `code`. |

Description cases report the delivery level separately from the pass/fail result. For example, attachment-only delivery can still fail if it produced duplicate files. The runner verifies provider API data. Use the native editor and requester portal to check how images display and who can see them.

### Image next to text (JFSHD-105)

```bash
npm run test:live:sandbox -- --image-next-to-text --keep --timeout 1200
npm run test:live:sandbox -- --image-next-to-text --resync-whole-rule --edit-next-to-image --keep --timeout 1800
```

`--image-next-to-text` adds `fresh_inline_image_next_to_text_resync` after the status checks; the usual checks run first. It runs on the Freshservice and the Freshdesk sandbox and needs inline image sync, the Freshworks bot's `serviceAgentId` and the [new-item filters](#media-test-rule-settings), but not the comment authors. It never changes the rule.

The check creates one Freshworks ticket with a PNG attachment and stages its description as an image inside a sentence, in the editor's native block: `<p>… The app shows: <img …> Please help.</p>` on Freshservice, the same in a `<div>` on Freshdesk. It reads the description back, confirms that the image still shares its block with text, and only then adds the creation tag and runs a manual sync. The Hub creates the Jira issue, copies the image and writes its linking steps (pairing comment and note, issue key field) as for any pair created from Freshworks. The report records, in `checks.fresh_inline_image_next_to_text_resync`:

1. `source`: the block and the text before and after the image as Freshworks stored them.
2. `jiraAdf`: how Jira stored the description that the transfer split into blocks: `blocks`, `textBeforeKeepsTrailingSpace`, `textAfterKeepsLeadingSpace` and `trailingEmptyParagraph`. This is the evidence for the open question in the JFSHD-105 entry of [Project Pitfalls §3](project-pitfalls.md): a forced Resync stays quiet only if Jira keeps the spaces at the edges of the split text and, after a Freshservice `<p>`, the empty paragraph at the end. The values are recorded, not judged; this step fails only when the image is not embedded in Jira at all.
3. `steps` `ordinary_polling`: the runner waits until both polling directions of the rule have completed a cycle that started after the transfer and the pair has no waiting or running job. It then compares both records with how it read them right after the creation job, and reads the log run of every job of the pair, other than the creation job, that finished after the manual sync was requested (`runs`: `jobId`, `type`, `direction`, `updatedFields`). That includes a poll that ran right after the creation job (a poll of the record queued during the creation waits for the creation to release the record and then runs, so it can finish before the runner sees the creation complete; with `QUEUE_CONCURRENCY` above 1 other jobs run next to it) and one that finished while the runner checked the transfer. The check fails (`POLL_NOT_QUIET`) when the Jira description changed, when the Freshworks description changed its text or its images (`data-id`, URL without its query, `alt`), when a new note, comment or file appeared on either side, or when one of those runs lists `description` in an `UPDATE_TICKET` or `UPDATE_ISSUE` entry. The log catches a Freshworks description write that keeps the text and the tags, such as a block split around the image, which the comparison cannot tell from a re-read (`changes.freshDescriptionExact` only records it). Other fields in `updatedFields`, and changed `updated_at` timestamps, are only recorded. A job of the pair that failed in that time fails the check (`POLL_JOB_FAILED`, `failedJobs`). A maintenance pause skips the check.
4. `steps` `forced_resync`, only with `--resync-whole-rule`; see [Forced resync of the whole rule](#forced-resync-of-the-whole-rule). Without the flag the step is `not_requested`, and the check can pass without a forced resync.
5. `steps` `jira_edit`, only with `--edit-next-to-image`: the runner appends ` Edited in Jira.` to the Jira text after the image and runs a manual sync from Jira. The check fails unless Freshworks receives the text with an `<img>` that still references the original attachment, no `[Image:` text and no new note or file, and unless the tag is the one Freshworks held before the edit: the same `data-id`, URL (without its query) and `alt` (`tagKept`). `dataIdKept` and `altKept` record whether the tag kept the fixture's `data-id` and `alt`.

| Code | Meaning |
|---|---|
| `MEDIA_SOURCE_SHAPE_MISSING` (skipped) | Freshworks moved the image into a block of its own; the ticket was not tagged. |
| `MEDIA_DESCRIPTION_IMAGE_MISSING`, `MEDIA_INLINE_NOT_DELIVERED` | The Jira issue has no copy of the image, or its description does not embed it. |
| `POLL_JOB_FAILED`, `POLL_NOT_QUIET` | A job of the pair failed after the creation job, or the pair was written after it (a compared change, or `description` in the `updatedFields` of one of its jobs). |
| `RESYNC_JOB_FAILED`, `FORCED_RESYNC_NOT_QUIET` | The forced resync job of the pair failed, or it wrote to the pair. |
| `RESYNC_NOT_FROM_JIRA` (skipped) | `LAST_WINS` resynced the pair from Freshworks, so the Jira path was not exercised. |
| `JIRA_EDIT_TARGET_MISSING` (skipped), `JIRA_EDIT_NOT_WRITTEN`, `JIRA_EDIT_LOST_IMAGE`, `JIRA_EDIT_TAG_CHANGED`, `JIRA_EDIT_EXTRA_WRITES` | No text after the image in Jira; the edit did not reach Freshworks; the image was lost or replaced by text; the image is there but not as the original tag (another `data-id`, URL or `alt`); a note, comment or file was added. |

#### Forced resync of the whole rule

The Hub queues a forced resync (`RESYNC_LINK` with `forceFieldSync`) of an existing pair through `POST /api/integrations/<id>/resync`, the **Resync** button of the rule, which queues one job for every link of the rule, or through `POST /api/integrations/<id>/links/<linkId>/resync` for one pair, which the description fixtures above use. A manual push (`POST /api/sync/manual`) is not forced. `--resync-whole-rule` still uses the rule-wide resync, so it resyncs every pair of the sandbox rule, including the records kept by earlier `--media` and `--keep` runs. A forced resync from Jira sends the mapped fields of each pair again, such as summary, status and priority, even when they did not change. On pairs transferred before the JFSHD-103 fix it can still rewrite a description image once, as a private-note copy of the Jira file (the first known remainder of that entry in [Project Pitfalls §3](project-pitfalls.md)). Check the rule's `linked` count on the **Sync rules** tab first, and use the flag only on the sandbox.

The runner records the response (`links`, `queued`, `alreadyQueued`), finds the job of its own pair in the queue, waits for it and reads its log run (`direction`, `updatedFields`). The check fails when that job fails, when its `UPDATE_TICKET` entry lists `description`, or when anything listed in step 3 changed. Under `LAST_WINS` the job syncs from the side updated last; when it ran from Freshworks the check is `skipped` with `RESYNC_NOT_FROM_JIRA`. The check runs last, so the jobs of the other links can still be running when the run ends (`ruleResyncStillActive`). Wait until the queue has no `RESYNC_LINK` job of the rule before the next run.

#### Inline image sync switched off

The runner never changes `syncInlineImages`, because the rule is shared sandbox configuration. To check a pair whose images were switched off after the transfer:

1. Run `npm run test:live:sandbox -- --image-next-to-text --keep` and note `jiraKey` and `freshTicketId` of the check in `run.json`.
2. Note the ticket's description through `GET /api/v2/tickets/<id>` or the agent UI: the `<img>` and its `data-id`.
3. Edit the sandbox rule in the dashboard and switch off inline image sync. Start no other live run until step 9.
4. Click **Resync** on the rule and wait until the queue has no pending `RESYNC_LINK` job.
5. Check that the description holds the same `<img>` and no `[Image:` text, that the ticket has no new note or attachment, and that the Jira issue is unchanged. In **Logs**, the resync run of the Jira issue shows `UPDATE_TICKET` without `description` among its fields.
6. In Jira, add a sentence to the text after the image and wait for the next poll (or push the pair from Jira). The ticket description shows the sentence and the same `<img>` tag as in step 2, with no `[Image:` text.
7. Preview the rule for the ticket number (Freshworks -> Jira): the description shows no change. Click **Resync** on the rule again. Freshworks was updated last, so under `LAST_WINS` this run goes from Freshworks to Jira. Check that the Jira description still shows the image (not `[Image: …]` text) and that the run of the Jira issue in **Logs** does not list `description`.
8. Edit the Jira text once more and check that the ticket still holds the same `<img>`.
9. Switch inline image sync back on.

#### Cleanup

Without `--keep`, ordinary cleanup deletes the ticket and the Jira issue (both carry the run prefix) and then their link, as for the main fixture. With `--keep`, together with `--media`, or when a creation or job outcome is uncertain, both records and the link remain.

### Typed custom fields (JFSHD-106)

Every run includes eight optional checks of Freshworks → Jira values written to typed Jira fields ([Project Pitfalls §9](project-pitfalls.md)): `fresh_custom_option_to_jira`, `fresh_custom_multiselect_to_jira`, `fresh_custom_textarea_to_jira`, `fresh_custom_number_to_jira`, `fresh_custom_date_to_jira`, `fresh_custom_datetime_to_jira`, `fresh_custom_user_to_jira` and `fresh_custom_labels_to_jira`. They run on the open test pair after the comment and media checks and before the priority and status checks. A check is `skipped`, never failed, when the rule has no suitable mapping for its type, and none of them is a required sandbox check. A check that runs and fails still fails the run.

The runner reads the edit screen of the test issue (`GET /rest/api/3/issue/<key>/editmeta`) and selects the rule's field mappings that write a `customfield_*` field (other than the rule's ticket-ID field) or `labels`, are not `JIRA_TO_FRESH` only and have **Sync on update** on. It classifies each by the Jira field schema and records why a mapping cannot be checked:

- the Jira field is not on the edit screen, or has a type these checks do not cover, such as a short text field or a cascading select (the report's `limitations` lists these mappings);
- more than one mapping writes the Jira field, the mapping has a value mapping, or its Freshworks field is a standard field other than `tags`;
- a trigger filter for **All items** or **Synced items** names the Jira or the Freshworks field (writing the test value could stop the pair from syncing);
- the rule is `JIRA_TO_FRESH` or `JIRA_WINS`, or the edit screen could not be read: every check is skipped.

#### Sandbox fields and mappings

On the Jira project of the sandbox rule (`LIVE_TEST_JIRA_PROJECT_KEY`), add these fields to the create and edit screens of the rule's issue type. On the Freshworks tenant, add the matching custom ticket fields, then map each pair in the rule editor as `BIDIRECTIONAL` (or `FRESH_TO_JIRA`), with update sync on and no value mapping. The Jira field is its ID, such as `customfield_10050`.

| Check | Jira field | Freshworks field | Value the runner writes in Freshworks | Jira value compared |
|---|---|---|---|---|
| `option` | Select List (single choice), at least two options | Dropdown with the same choices, spelled exactly like the Jira options | The value of the first, then the second enabled Jira option | The option value |
| `multiselect` | Select List (multiple choices), at least two options | Multi-select with the same choices, or `tags` (not a dropdown: the runner writes a list, which Freshservice stores there as text) | A list with one option value per step | The option values, sorted |
| `textarea` | Paragraph (multi-line text) | Paragraph (multi-line text) | `<run prefix> first` and a second line | The ADF text, line by line (empty lines and edge spaces ignored) |
| `number` | Number | Number | `17`, then `42` | The number |
| `date` | Date Picker | Date | Today and yesterday (UTC), `YYYY-MM-DD` | The date |
| `datetime` | Date Time Picker | Date | Today and yesterday (UTC) | The instant: midnight UTC of that date, whatever offset Jira answers with |
| `user` | User Picker (single user) | Number holding a Freshworks agent ID | The `freshUserId` of the rule's user mappings | `accountId` |
| `labels` | Labels (system field) | `tags`, or a single-line text field | Two labels (`tags`) or one label (text field) made from the run prefix, without spaces | The labels, sorted |

The user check needs **User mappings** on the rule (`userSync.userMappings`) with both a Freshworks agent ID and a Jira account ID, ideally two rows for two different users; the runner writes the first two. With one row it clears the field in between, so the user is always a change. A Freshworks dropdown accepts only its own choices, so a choice spelled differently from the Jira option fails the check: Freshdesk rejects the write, while Freshservice was seen to store a list outside the choices as text. The `labels` check overwrites the tags of the test ticket.

Run the `date` and `datetime` checks with an empty **Time zone of dates** on the bot connection. The runner writes a plain date and expects that day, or midnight UTC of it. Freshservice stores it as midnight UTC, which a zone west of UTC reads as the day before (`date` fails). Freshdesk keeps the plain date, which any zone with an offset turns into its own midnight (`datetime` fails).

#### What a check does

For each selected mapping of its type the check uses the same steps as the priority and status checks (`runFieldScenario`): it writes a value to the Freshworks ticket, waits until Freshworks returns it, runs a manual sync from Freshworks and waits until Jira holds the expected value while the Freshworks value stays put. It does this for both values, first switching to the other value when the field already holds one. `checks.<name>.steps` lists one entry per Jira field with its steps. A value the Hub does not write (a `SKIPPED` entry `Jira field value not written: <field> (<reason>)` in **Logs**) fails the check with `MAPPING_CHECK_INCOMPLETE`; the failed step's `reason` is `MAPPING_VALUE_NOT_OBSERVED`.

Then the `no_echo` step waits for two polling cycles of the rule that start after the last manual sync and for the pair to have no waiting or running job. It reads the log run of every other job of the pair that finished since the first test write (`runs`: `jobId`, `type`, `direction`, `updatedFields`) and reads both records again. The check fails with `CUSTOM_FIELD_NOT_QUIET` when a Jira → Freshworks run lists the Freshworks field (`tags`, or `customFields`, which names all custom fields of an update together), when a run that finished after the last manual sync lists the Jira or the Freshworks field (`echoes`), or when a value differs from the last one written (`changed`). It fails with `CUSTOM_FIELD_JOB_FAILED` when a job of the pair failed (`failedJobs`). A Freshworks → Jira run before the last manual sync can be a poll that saw the test write first and does not count. With `--manual-only`, during a maintenance pause or outside the rule's operating hours, the step is `not_checked` and the check passes on the mapping steps alone.

Each running check waits for two polling cycles, so allow time: with a 30-second polling interval and all eight types mapped, run with `--timeout 1800`. Cleanup is unchanged: the values stay on the fixture records, which are deleted unless the run keeps them.

### Conditional mapping row (JFSHD-95)

`fresh_condition_switch_to_jira` runs after the typed field checks. It is optional in the same way: without a suitable row it is `skipped` with the reason. It checks a field mapping row with a condition on the ticket ([Project Pitfalls §57](project-pitfalls.md)). The typed checks leave such a row out. The runner writes a first text while the condition is not met, and Jira must not change. It then changes only the condition field, and Jira must get the first text. It writes a second text while the condition is not met, and Jira must keep the first one. It meets the condition again, and Jira must get the second text. Each step is a manual sync from Freshworks. The `no_echo` step of the typed checks follows.

The sandbox needs one row like this. It needs no custom ticket field on Freshservice.

```json
{
  "jiraField": "customfield_10555",
  "freshField": "resolution_notes",
  "direction": "FRESH_TO_JIRA",
  "condition": {
    "freshFilters": [{ "field": "urgency", "operator": "EQUALS", "value": "3" }]
  }
}
```

The Jira field must be a short text or paragraph custom field on the edit screen of the test issue. If Freshworks returns the notes as HTML, use a paragraph field, because a short text field gets the tags.

The source is a custom field or `resolution_notes`. The condition must be one `EQUALS` or `NOT_EQUALS` condition with a value. It reads another custom field, `urgency` or `impact` (value `1`, `2` or `3`). A custom field here must be a single-line text field, not a dropdown, because the runner writes its own texts. The row needs **Sync on update** on, no value mapping and no empty fallback. No other row may write the Jira field. No trigger filter for **All items** or **Synced items** may name one of the three fields. The rule must not be `JIRA_TO_FRESH` or `JIRA_WINS`.

## Test accounts for comments

Create two separate test authors on the same tenants as the rule. Keep the bots' `serviceAccountId` and `serviceAgentId` on the rule's connections so the Hub can identify and filter its own copies.

- **Jira.** Give a separate Atlassian account project access and permission to add comments. To test **Reply to customer** and **Add internal note** in the UI, use a Jira Service Management request and an agent role that permits both actions. The rule's `jiraUnflaggedCommentVisibility` setting controls how the Hub treats unflagged Jira comments. [Jira Service Management issue permissions](https://support.atlassian.com/jira-service-management-cloud/docs/edit-and-share-issues/)
- **Freshworks.** Give a separate agent access to the test tickets and permission to add both public and private notes. For Freshservice, grant access to the test workspace. [Freshservice notes](https://support.freshservice.com/support/solutions/articles/154967-private-notes-for-internal-sharing)

### Manual comment checks

1. Create a linked issue and ticket in the sandbox. Check the rule's filters, `syncComments`, and `syncInternalNotes`. Confirm the authors and bots can see the corresponding records.
2. Sign in as each test author. On each provider, add one public and one internal or private comment with unique text. On a regular Jira issue, also test the rule's `jiraUnflaggedCommentVisibility` setting.
3. Wait for polling or open **Manual sync**, select the sandbox rule and submit the form separately for the Jira key and the Freshservice ticket ID. Verify the body, visibility, and single copy at the destination. On customer-facing test records, check private visibility using the requester portal.
4. Replay both directions and confirm there is still one copy. Edit the original text and confirm the existing copy updates once.

### Automated comment checks

Create a `Jira Comment Author` connection and a `Freshservice Comment Author` or `Freshdesk Comment Author` connection for the selected platform. Use the Jira author's email and API token and the Freshworks author's own API key. Set `LIVE_JIRA_COMMENT_CONNECTION` and `LIVE_FRESH_COMMENT_CONNECTION` in `.env.live-test` to use other IDs or names. A configuration with one author requires the second. Before creating records the runner verifies both tenants and confirms that the provider identities of the authors differ from those of the bots. [Atlassian API tokens](https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/) · [Freshservice API](https://api.freshservice.com/)

`bot_comments_and_private_notes` posts comments under the two author identities. It verifies the destination text, author and visibility through the APIs, then replays both sync directions to check for duplicates. A public Jira copy must lack the internal flag and Jira visibility restrictions. Confirm customer-visible behavior separately in the Jira Service Management portal. See `checks.bot_comments_and_private_notes.steps` in `run.json` for the four cases.

## Running against an existing Hub

Use this profile with an existing test Hub and database. The runner opens the database read-only and loads credentials from the `connections` table. It selects the oldest connection of each type by default. Use IDs or names with `--jira-connection` and `--fresh-connection` or the corresponding `LIVE_JIRA_CONNECTION` and `LIVE_FRESH_CONNECTION` settings. The selected connections must match the integration's `jiraConnectionId` and `freshConnectionId`.

When the database encrypts connection settings, provide its `SETTINGS_ENCRYPTION_KEY` through the environment or `.env`. With an existing Docker deployment, use `docker compose up -d --build` to update the server while retaining the `./data` mount. Check that the chosen rule is enabled and both connections pass **Test** in the dashboard. To find the rule ID, use **Sync rules** or authenticated `GET /api/integrations`. The runner selects the only enabled rule when `--integration` is omitted.

```bash
npm run test:live -- --integration <id> --list
npm run test:live -- --integration <id>
npm run test:live -- --integration <id> --keep --timeout 180
npm run test:live -- --platform freshdesk --integration <freshdesk-rule-id> --jira-connection <jira-id> --fresh-connection <freshdesk-id>
npm run test:live -- --platform freshservice --integration <freshservice-rule-id> --jira-connection <jira-id> --fresh-connection <freshservice-id>
```

| Option | Behavior |
|---|---|
| `--list` | Lists scenarios without making provider requests. |
| `--platform freshdesk\|freshservice` | Requires the selected Freshworks connection to use this platform and filters the scenario list. |
| `--integration <id>` | Selects an enabled rule. |
| `--jira-connection <id\|name>`, `--fresh-connection <id\|name>` | Selects the stored bot credentials for the rule. |
| `--keep` | Retains the records and links from this run. |
| `--timeout <seconds>` | Sets the overall deadline. The default is 600 seconds. |
| `--manual-only` | Skips the automatic polling check. |
| `--base-url <url>` | Selects the running Hub. The local default is `http://127.0.0.1:3000`. |
| `--database <path>` | Selects an existing connection database. The local default is `./data/sync.db`. |

## Media test rule settings

Map the Jira summary to the Freshworks subject and map descriptions in both directions. For example, map Jira priorities `Low/Medium/High/Highest` to Freshworks `1/2/3/4`. Use status mappings that match your Jira workflow and Freshworks ticket settings.

Under **New items**, require a Jira label and a Freshworks tag. Leave **All items** and **Synced items** filters empty for this rule. The runner stages each description and verifies its image before it adds the label or tag that allows the record to sync.

On Freshdesk, the runner creates the description fixture ticket with the rule's ticket type (`freshTicketType`), so the rule that routes new tickets by type picks it up. On Freshservice it creates the ticket in the rule's workspace (`freshWorkspaceId`), when the rule names one. It reads attachments from their `attachment_url` and never from the Freshservice-only `/api/v2/attachments/<id>` endpoint.

Set `LIVE_TEST_MEDIA_JIRA_LABEL` and `LIVE_TEST_MEDIA_FRESH_TAG` in `.env.live-test` to match the rule. The defaults are `freshservice-integration` and `escalate`.

## Scenario behavior and cleanup

- The runner submits manual sync jobs through `POST /api/sync/manual` and waits on the real queue. The automatic polling scenario waits for an update without submitting a job.
- The server paces its own provider requests from the rate-limit headers and pauses only the site that answered HTTP 429 ([Project Pitfalls §20](project-pitfalls.md)); the live runner builds its clients directly, so it is neither paced nor attributed.
- To avoid hitting burst or per-minute rate limits on **Jira Cloud Free** or trial Freshworks plans (especially during `--media` runs), the runner automatically retries `HTTP 429` responses on direct provider calls (respecting `Retry-After`, up to 4 retries, capped at 60 s) and pauses briefly between checks (`LIVE_TEST_STEP_DELAY_MS`, default `400` ms). Set `LIVE_TEST_STEP_DELAY_MS=0` to disable the inter-check delay.
- `fresh_attachment_download` checks the bytes retrieved from the attachment URL on both platforms. `fresh_attachment_api_download` checks `GET /api/v2/attachments/<id>` on Freshservice. `fresh_inline_metadata_download` resolves a real conversation attachment from synthetic HTML and checks the bytes in memory. Test native editor output separately.
- Priority and status checks exercise the rule's applicable mappings and confirm that the source stays stable while the destination changes. When the current value already matches, the runner first tries another mapping. Status checks use available Jira workflow transitions. Freshservice status 4 or 5 uses configured `freshResolveFields` in the same update, such as `resolution_notes` when required. Explicit field mappings for status or priority take precedence. The runner records unsupported values and failed or skipped checks in the report. Status checks run last because a closed record can restrict edits.
- Each run marks its records with a unique prefix. Ordinary cleanup verifies the prefix, deletes that run's remote records, and removes their local link and unfinished jobs after both providers confirm deletion. A Freshservice response with the same ticket ID and `deleted: true` counts as confirmation. Sync logs and completed job history are retained. With `--keep`, or when a creation or job outcome is uncertain, the test records remain available for inspection. Uncertain outcomes fail the run.
- Share reports only after checking that they contain no credentials, bot IDs, authorization headers, or signed attachment URLs.

## Resetting the sandbox database (logs, links, failed jobs)

Use this procedure to clear sync history from the sandbox without touching the remote Jira or Freshservice records. Remote tickets are removed by hand.

**Do not run SQL against the database while the sandbox container is running.** The server writes to the same file all the time. Writing to it concurrently corrupted `data/live-test/sync.db` once (`database disk image is malformed`, discovery and RECONCILE failing on every cycle). Always stop the container first.

Procedure, run from the repository root:

1. Stop the sandbox (data is kept in `./data/live-test`):
   ```bash
   docker compose -f docker-compose.live-test.yml stop
   ```
2. Back up the database files (optional but recommended):
   ```bash
   ts=$(date -u +%Y%m%dT%H%M%SZ)
   mkdir -p data/live-test/backups-$ts && cp -p data/live-test/sync.db* data/live-test/backups-$ts/
   ```
3. Inspect what will be removed:
   ```bash
   sqlite3 data/live-test/sync.db "select 'logs',count(*) from sync_logs; select 'links',count(*) from sync_links; select 'resolved intents',count(*) from creation_intents where remote_result is not null; select status,count(*) from queue_jobs group by status;"
   ```
4. Delete logs, links, the resolved creation intents of those links and failed jobs in one transaction, then check integrity:
   ```bash
   sqlite3 data/live-test/sync.db "BEGIN; DELETE FROM sync_logs; DELETE FROM sync_links; DELETE FROM creation_intents WHERE remote_result IS NOT NULL; DELETE FROM queue_jobs WHERE status='FAILED'; COMMIT; PRAGMA integrity_check;"
   ```
   Expected: `ok`. A resolved intent left without its link blocks creation of that record by every rule on a connection to the same site ([Project Pitfalls §18](project-pitfalls.md)). Unresolved intents are kept: their remote outcome is unknown. Completed jobs are kept; they are removed by the normal 24 h retention.
5. Start the sandbox and wait for health:
   ```bash
   docker compose -f docker-compose.live-test.yml up -d
   for i in $(seq 1 10); do curl -s -m 3 http://127.0.0.1:3001/api/health && break; sleep 2; done
   ```

Notes:
- `synced_comments` and `synced_attachments` are not cleared by this procedure. After links are deleted they can reference missing `sync_links` rows; remove them only if a fully clean dedup state is needed.
- `sqlite3 .recover` is not available in the system build (`no such table: sqlite_dbpage`). For a damaged database use `.dump` into a new file, load it in a single transaction without the trailing `ROLLBACK`, then run `PRAGMA integrity_check` before swapping the file in.
- Failed `POLL_SYNC` jobs that repeat on every cycle (for example a sub-task transition, `No Jira transition to status Resolved for <ticket>`) come back after deletion. A status of a ticket's own Jira issue that the workflow cannot reach is a `SKIPPED` entry, not a failed job. Fix the workflow or the status mapping for that ticket, or remove the ticket on the remote side.
