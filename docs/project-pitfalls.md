# Project Pitfalls & Invariants

Non-obvious behaviour of this project that has caused (or nearly caused) bugs. It is a living
document: **before planning any non-trivial feature, read the planning checklist below and the
sections of the area you change (`AGENTS.md`, "Where to Read", lists them per area), and add to it
whenever a new pitfall is found** — by an agent on its own or together with a maintainer. Each
entry states the rule, why it holds, and how to check a design against it.

## Planning checklist

Before planning a feature that writes to Jira or Freshworks (fields, descriptions, comments,
attachments, links, statuses), answer each question in the plan:

1. **Echo loop** — after our write, will the next poll in the *opposite* direction see "no change"?
   Is the baseline recorded from what the provider *stored*, not from what we *sent*? (see §1)
2. **Duplicates** — if the same content comes back from the other side, is it recognised (by
   provider id or content hash) instead of uploaded/created again? Is a record linked, or being created,
   through another connection to the same site treated as linked? (see §2, §18)
3. **Lossy representations** — does the change round-trip through a placeholder or a format that
   loses information (e.g. `[Image: X]`)? (see §3)
4. **Visibility** — can content from a private/internal context end up in a public one? (see §4)
5. **Idempotency/recovery** — if the process dies between the remote write and the local record,
   does a retry find the earlier write (markers, `deliverSideEffect`, `createWithRecovery`)? Can a provider
   rate limit make it consume an attempt, fail a job, or look like a rejection? (see §7, §20)
6. **Concurrency** — can a job of the same record or pair run in another queue slot meanwhile? Is the record read
   before its lock checked against writes made during the read, and is `RecordBusyError` thrown only before any
   write? (see §35)

If any answer is "not sure", the plan must say how it will be verified (test or live check).

## 1. Echo loops: baselines must come from what the provider stored

There is no circuit breaker that stops a ping-pong. Loops are prevented only because every write
records the written state as the new baseline of the target side (`recordJiraWrite`,
`recordFreshWrite` in `src/services/sync/linkSnapshots.ts`; snapshots in `link.metadata.jiraSnapshot`
/ `freshSnapshot`, checksums in `link.jiraChecksum` / `freshChecksum`). The next poll compares the
current remote state with that baseline via `normalizeDescription` / `fieldsChangedSince`.

- **Pitfall:** providers rewrite content on save. Jira may change ADF media nodes (drop `alt`, add
  width); Freshworks may rewrite `<img src>` (signed URLs). A baseline built from the *sent* payload
  then differs from the next read and is treated as a user edit → echoed back → loop.
- **Rule:** record the baseline from the provider's response or a readback whenever content can be
  rewritten (descriptions with images especially). Keep it detectable when a real concurrent edit
  happened (compare structure, ignoring provider-only attributes).
- **Check:** a test that runs A→B, then polls B→A, then A→B with fake providers that rewrite the
  content, and asserts no writes and no new attachments on the second round. Live: after a scenario,
  wait 2–3 poll cycles; `sync_logs` must show only `SKIPPED … No field changes`.
- **A process that dies between a field write and the link save (JFSHD-153):** the written side then carries a change
  no baseline knows, and neither handler compares a field with the target's current value before it writes it (the
  payload is built from the source's change against its own baseline). The conflict policy decides who repeats the
  write. Under `LAST_WINS` the rerun of the job is suppressed (`suppressFieldSync`: the written record is the newer one
  and differs from its baseline), and the next poll of the written side takes that write for an edit and copies the
  same value back to the source once. When the source wins (`JIRA_WINS` / `FRESH_WINS` in its favour, a manual sync,
  or provider clocks that put the source later), the rerun itself writes the value to the target again and records
  both baselines. Either way it is one redundant write of the current value, never of the old one, and later polls
  write nothing. A change that makes the rerun skip or repeat differently must keep that bound. Check:
  `src/tests/concurrentOperations.test.ts` (the process killed after Jira or Freshworks accepted an update, under
  `LAST_WINS` and with the source winning, then started again over the same database file).
- **Manual link (JFSHD-108):** a pair linked without a sync gets its baselines from the records as read,
  built by `buildJiraBaseline` / `buildFreshBaseline` (`linkSnapshots.ts`), the builders both handlers use.
  Never build a manual baseline any other way: a snapshot that differs from what a handler would build is an
  edit on the next poll. The linking artifacts (ID fields, Jira link field) advance a baseline only when a field
  mapping reads the written field; `recordFreshWrite` clears the checksum, so calling it for an unmapped field
  would turn the next poll into a full update. A directed initial sync goes through the existing forced-sync
  path and its readback. Check: `src/tests/manualLinkEngine.test.ts` (two poll rounds in both directions and a
  sweep under every conflict policy write nothing; mapped artifact field; provider that rewrites content).
- **One-way mirrors (JFSHD-144, §31):** a deliberate exception, like the transition fields of §30. After a handler's own
  write, a one-way mapping of the other direction that reads the written field keeps its old baseline, so the next poll
  copies the new value once. It ends there: a field a mapping may have written leaves no mirror behind (a Freshworks
  `title` source aside, §31), and no refresh writes a field the other direction syncs by default. Check: the round-based
  tests in `src/tests/oneWayMappingClaims.test.ts`.
- **Tolerant field comparison (JFSHD-106):** `jiraFieldMatches` (`linkSnapshots.ts`) treats a Jira value as unchanged
  when Jira only rewrote it: expanded option, user and reference objects (extra keys; `self`, `avatarUrls`, `iconUrl`
  ignored), lists in another order, `null`/`''`/`[]` and a missing value as the same empty value, the same instant in
  another offset (`+0000`, `Z`, `+02:00`), ADF documents that render the same, and users by `accountId` alone. Jira →
  Freshworks custom-field change detection (`jiraToFresh.ts`) uses it instead of comparing JSON text, so the stored
  snapshots stay as read (raw) and existing links see no change after the upgrade. Check:
  `src/tests/jiraFieldShaping.test.ts`, `src/tests/typedJiraFieldSync.test.ts`.
- **Fields missing from the answer to a write (JFSHD-222, seen live 2026-12-30):** Freshservice leaves `impact` and
  `urgency` out of its answer to a ticket create or update, also when the request wrote them; only a GET returns them.
  `freshWriteAnswer.ts` alone fills the gap, for every baseline built from such an answer:
  - A code that was sent goes into the baseline as the stored number (`High (ID: 3)` is `3`), without a request. An
    agent's edit made right after the write therefore stays visible as an edit; a readback would hide it.
  - A value Freshservice chose itself is read from the ticket: a creation that did not send the field (create switch off,
    condition not met, empty Jira field), an update that cleared it (`null` sets it back to `1`), and a field that a
    Freshworks → Jira condition reads at the start of the pair. A failed read is logged and never fails the run.
  - The read of a creation comes after the link is saved, as in the other handler: a poll of the new ticket that runs
    meanwhile finds the pair, and a restart does not have to recover it. The stored result of the creation holds the codes
    it sent, so a run that finishes it later does not take the present Jira value for what the ticket got.
  - A field that only a Freshworks → Jira mapping reads gets no baseline from the creation: Jira has no value for it, so the
    first Freshworks run copies it.
  - **Why:** without a baseline, or with the text that was sent, the next Freshworks poll took the stored code for an edit and
    wrote it to Jira: `Silver` became `Gold` when both map to one code, a cleared field got the default back, and
    LAST_WINS held back Jira edits of a ticket that had not changed.
  - **Known remainders:** an edit made between a write and its read back becomes the baseline: it does not reach Jira, and
    when a later run finishes an interrupted creation, the full sync from Jira can replace it. When the read fails, or the
    process ends before it, the default goes to Jira once.
  - **Priority:** an account can calculate the priority from impact and urgency (seen live), and the answer holds the
    result. After an update that did not send the priority, the next Freshworks poll copies it to Jira as a change of the
    ticket. After a creation, or an update that sent the priority too, the result is the baseline and Jira keeps its own.
  - **Check:** `src/tests/freshWriteAnswers.test.ts` (the real client over a provider that answers like this). A new
    standard field: compare the keys of a `PUT` answer with those of a GET on a live account.
- **Text templates and labels ⟷ tags (JFSHD-110, §36):** a created record's snapshot holds its stored, rendered title;
  a copy back removes only this pair's creation affix and leaves the snapshots raw; a labels ⟷ tags write records the
  merged list it wrote, and an equal set is not written. Check: the round tests of `src/tests/titleTemplates.test.ts` and
  `src/tests/labelTagSync.test.ts`.

## 2. Duplicates: content coming back must be recognised

Images/attachments travel both ways. If the receiving side cannot tell that an incoming image is one
we sent earlier, each round trip uploads a new copy (the worst kind of loop — it grows).

- `synced_attachments.file_hash` stores `inline:sha:<sha256>` keys used by `inlineImageRegistry`
  (`src/services/sync/attachmentSync.ts`) to map a downloaded image back to an existing Jira attachment.
- When provider metadata identifies a Freshworks file referenced inline, share its attachment ID
  and upload reservation with the regular attachment pass. Store the verified Freshworks ID and
  Jira REST attachment ID on the inline hash row. Recognize older `inline:id:<id>` rows on replay.
  Regular files with different IDs stay distinct even when their names and bytes match.
- Hash fallback can bind one unclaimed inline upload to a regular file on the same link, or let anonymous inline media reuse a unique regular upload.
- Check with a description image that also appears in `ticket.attachments`. Creation, replay, and
  recovery after the Jira upload must use the same Jira attachment.
- Known gaps: Jira→Freshworks attachment rows created before the description-image fix, and uploads
  recovered through `deliverSideEffect` (bytes never downloaded), have no hash — such an image coming
  back inside a Freshworks description is uploaded to Jira once more.
- **Manual link:** everything that already exists on a pair linked by an operator must be recorded as seen,
  not copied. The link transaction seeds one-sided `synced_comments` rows (Jira comment id or Freshworks
  conversation id, with the hash the sync compares: `jiraCommentHash` / `freshNoteHash`) and one-sided
  `synced_attachments` rows (Jira, ticket and conversation attachment ids). The comment sync treats a one-sided
  row as final: no copy, no edit propagation, no log entry per poll. Children that already mirror each other
  (a re-link after an unlink: the unlink cascades `synced_tasks`) are recognised by their effect markers or the
  `[KEY] ` task title prefix and seeded as `synced_tasks` pairs; counting them as unmirrored would duplicate each
  child in both directions. A link that would mirror other existing children needs `allowSubtaskMirroring: true`
  (otherwise `409`).
  Known gap: seeded attachment rows have no `file_hash`, so an image in one side's description is not
  recognised by content and can be transferred once by a later description sync. Check:
  `src/tests/manualLinkEngine.test.ts` (no writes or uploads after link; a comment added after the link is
  synced exactly once; editing a seeded note or comment writes nothing).

## 3. `[Image: X]` placeholders are lossy

`adfToHtml` renders an ADF media node as `<p><em>[Image: X]</em></p>` (X = `alt`, else media id), and
`processFreshHtmlImagesForJira` replaces `<img>` with the same text. Consequences:

- A real Jira image and a literal text placeholder render to **identical HTML**, so equality checks on
  `adfToHtml` output cannot tell them apart (a broken description can look "unchanged").
- Text placeholders must be turned back into real images explicitly: `embedFreshInlineImages`
  (J→F, `<img>` pointing at the Freshworks attachment) and `embedInlineMedia` (F→J, ADF `mediaSingle`
  with a Jira media UUID). Any new place that writes rich text must do the same, or images degrade to
  text after one round trip.
- Jira Cloud ADF media ids are Media Services UUIDs, not REST attachment ids; resolve them through
  `jiraClient.getAttachmentMediaId`. Never trust ids or URLs from user-supplied HTML.
- Freshworks wraps images as `<p><img></p>`; replacing the `<img>` with a `<p>…</p>` placeholder nests
  paragraphs, which `htmlToAdf` turns into empty paragraphs (blank lines in Jira) around the image.
  `embedInlineMedia` drops empty paragraphs adjacent to the images it embeds; text-only placeholders
  still carry them.
- `[Image omitted]` (an image the download policy rejected, §6) is the same kind of lossy text. In descriptions
  it is turned back into the original Freshworks `<img>` by `restoreOmittedImages` before any Jira → Freshworks
  write, with `syncInlineImages` on and off (JFSHD-105); a new path that writes a Jira description to Freshworks
  must call it too.
- **Our own `[Image: X]` text for an `<img>` Freshworks still holds is not a Jira change (JFSHD-100).**
  - **Rule:** every Jira → Freshworks description comparison drops the description when
    `isLossyImageRendering(proposed, target)` (`src/services/jira/adfHelper.ts`) is true: the Freshworks
    description holds an `<img>` and both sides are equal after `adfToHtml(descriptionToAdf(…))` and
    `normalizeDescription`. `freshDescriptionToWrite` (`src/services/sync/descriptionImageSync.ts`, called by
    `jiraToFresh.ts` and `rulePreview.ts`, §10) checks it next to its placeholder comparison (`sameAsFresh`), after
    `restoreOmittedImages` but before `restoreTransferredImages`, with `syncInlineImages` on and off. A new path that
    writes a Jira description to Freshworks must call it too. The order matters: a description that mixes
    `[Image omitted]` and this text only matches once the omitted tags are back, and a tag `restoreTransferredImages`
    put back renders here as `[Image: <alt or attached>]`, so images without alt or with the same alt would look
    alike and a Jira reorder or replacement among them would count as no change.
  - **Why:** `htmlInlines` writes each `<img>` to Jira as an unmarked text node `[Image: <alt or attached>]` (a
    link around it is lost) whenever the image is not transferred: a recovered creation never transfers it, and a
    transfer can fail or be suppressed (`LAST_WINS` after a lost creation response). None of the other comparisons
    matches that text: the placeholder comparison turns target images into `<em>` placeholders, `restoreOmittedImages`
    handles only `[Image omitted]` (and `restoreTransferredImages` only the italic placeholders of transferred copies),
    `embedKnownFreshImages` needs a Jira media node. A resume from Jira or a forced resync
    then wrote the text over the customer's image, recorded it as the Freshworks baseline and logged `SUCCESS`: a
    silent, permanent loss. (An ordinary manual push writes only fields that changed, so it does not send an
    unchanged description.)
  - **What it ignores:** whatever the Freshworks → Jira conversion cannot carry: image identity (`src`,
    `data-id`), a link or marks around an image, and HTML that ADF cannot hold. Jira-side text, formatting and alt
    changes and a real Jira media node (rendered as `<em>[Image: …]</em>`) all still differ, and without an `<img>`
    in Freshworks the predicate is always false, so typed `[Image: …]` text stays an edit.
  - **Known remainder:** the predicate compares whole descriptions with the *current* Freshworks description, so
    the images are kept only while both the Jira text and the Freshworks description are unchanged since the
    creation. Any edit on either side makes a Jira-side write send the Jira text, which then replaces the `<img>`:
    a genuine Jira edit of a description that still holds such text (the `pendingJiraDescription` repair skipped
    because Jira changed, or `syncInlineImages` off), and a Freshworks description edit (text, alt text or images)
    followed by a Jira-side write — a resume from Jira of a pair in review (Freshworks polls do not reach Jira
    while the pair is in review) or a forced Resync under `JIRA_WINS` (the Freshworks edit never reached Jira).
    Restoring the tags would need positional matching (§6), which needs its own decision. Not verified live
    whether Jira Cloud re-splits the stored text nodes in a way `normalizeDescription` does not merge.
  - **Check:** `src/tests/descriptionPlaceholderEcho.test.ts` (resume from Jira on both platforms, images on and
    off, alt text, image in a link, no alt, `FRESH_WINS`; lost creation response with a retitle and a later Resync;
    a mixed `[Image omitted]` description under a forced Resync; preview; no echo in three later polls; guards for
    genuine edits and descriptions without images; the Jira-edit and Freshworks-edit remainders pinned), the `isLossyImageRendering` tests in `src/tests/adfHelper.test.ts` and the preview test in
    `src/tests/rulePreview.test.ts`.
- **A Freshworks description image transferred to Jira equals the media node of its Jira copy (JFSHD-103).**
  - **Rule:** in the Jira → Freshworks description comparison an `<img>` that was transferred to Jira is labelled
    with the filename of its Jira copy, ahead of its alt text, with `syncInlineImages` on and off
    (`transferredImageLabels` in `src/services/sync/descriptionImageSync.ts`, the `transferred` option of
    `imagesAsPlaceholders`). The tie comes from the registry (the verified Freshworks id recorded for a Jira attachment
    is the tag's `data-id`, the ticket attachment whose provider URL its `src` carries, exactly or without signature
    parameters and only when one attachment has it, or the id in an attachment URL) or, for an image without provider
    metadata, from
    `link.metadata.transferredDescriptionImages` (`[omittedImageKey, Jira filename, Jira attachment id]`, written next
    to `omittedDescriptionImages` by the Freshworks → Jira creation, the `pendingJiraDescription` repair and every update
    that writes the Jira description). Only copies the Jira issue still holds count; a key recorded for two different
    files the issue still holds ties neither. With images off only tied images become placeholders (`transferredOnly`), so nothing else
    changes there. A new path that writes Jira descriptions to Freshworks must go through `freshDescriptionToWrite`.
  - **Why:** the transfer names the Jira copy `inline_image.sync-<hash>.png` (the side-effect marker name, so it
    cannot be the original alt) and the media node carries that name, while the Freshworks tag keeps its own alt.
    The two labels never matched, so the first forced Resync from Jira (`RESYNC_LINK`, the explicit resume) wrote the
    description with no Jira change: with metadata the `<img>` lost its alt and `data-id`; without metadata the image
    became `[Image: …]` text, the Jira copy was uploaded as a **private note** and embedded, leaving a duplicate that
    requesters may not see (§2, §4); with images off the text replaced the image for good. The rule preview reported
    a change even where the sync wrote nothing, because it did not share the comparison.
  - **Known remainder:** (1) pairs transferred before this fix without provider metadata have no recorded list, so
    their first forced Resync still writes the placeholder, uploads the private-note copy and embeds it (once; the
    next Freshworks → Jira description write records the list); with images off the placeholder text replaces the
    image for good; (2) without metadata, or with images off, a media node whose alt Jira dropped renders as its
    media UUID and is not tied (that needs a UUID → attachment lookup, a network call), so its placeholder is not
    restored either (next entry): with images off the first forced Resync, or any Jira edit, writes
    `[Image: <media UUID>]` text over the image **for good**; with images on and no metadata the image is replaced by
    a private-note copy; (3) a genuine Jira edit puts a tied tag back as Freshworks holds it (next entry), except
    where that restoration stops: two attachments of the Jira issue share the copy's filename, the one attachment
    with that filename is not the copy transferred for the tag (the copy was replaced by a new upload under its name,
    also once `syncAttachments` sent that upload to Freshworks and the registry recorded it), two different
    Freshworks tags tie to one copy, the placeholder lost its italic or sits in a code block, or Jira dropped the
    media alt (2). There the placeholder is written as before: with images on the Jira → Freshworks image transfer
    then embeds the copy where it can resolve it (by its page URL, with the Jira filename as alt and no `data-id`,
    or without metadata as a private-note copy), otherwise, and with images off, it stays `[Image: …]` text. The
    comparison still ties by filename, so such a replacement with no other Jira edit stays quiet and Freshworks
    keeps the old image (as before JFSHD-105);
    (4) a forged `data-id` of a transferred attachment on another `<img>` makes a forced write skip that tag (a
    suppressed write, nothing exposed). An image whose block the transfer split is covered by the next entry
    (JFSHD-105). Freshdesk `/inline/attachment?token=` URLs without `data-id` share one recorded key; they are told
    apart through the ticket's attachment URLs, and without provider metadata they are tied only while all of them
    map to the same Jira file. An image inside a link is not embedded in Jira (the copy stays linked `[Image: …]`
    text) and compares equal, so it stays quiet.
  - **Check:** `src/tests/resyncTransferredImage.test.ts`: two forced Resyncs after the transfer write and upload
    nothing (Freshservice and Freshdesk, alt / no alt / alt without `data-id` / neither, `JIRA_WINS`, Jira dropping
    the media alt, images switched off, resume from Jira, pairs with provider metadata transferred before the fix
    and tied through the registry by `data-id` and by URL, two Freshdesk `?token=` images and a CDN URL without an
    attachment id tied through the ticket attachments with images on and off, no provider metadata via creation, a creation whose initial
    status transition is retried, an update that adds an image, and repair), the preview agrees, no echo in three
    later polls; guards for Jira-origin pairs, text edits, image removal and replacement, an image inside a link;
    unit tests for the helpers and their false positives (an ambiguous key in both recording orders) and for a
    non-string mapped description, which is compared as text. Genuine edits and the restoration limits of (3) are
    checked under the next entry.
- **A transferred image survives a Jira-side write: it equals its Jira copy also when the transfer split its block,
  and a genuine Jira edit puts the original tag back (JFSHD-105).**
  - **Rule:** `freshDescriptionToWrite` (shared with the rule preview, §10) does the first three things, with
    `syncInlineImages` on and off; the Freshworks → Jira update does the last:
    - **Restore first.** Before any comparison, `restoreOmittedImages` (§6) and then `restoreTransferredImages`
      (`src/services/sync/inlineMediaEmbedding.ts`) turn our italic placeholders in the Jira description back into the
      tags of the current Freshworks description. `restoreTransferredImages` takes the `[Image: <copy filename>]` of
      each copy tied to a tag (previous entry) wherever Jira holds it: a media node, or the italic text Jira keeps in a
      list item, table cell, blockquote or heading, inside a link, span or bold text, or in a Freshdesk block styled
      bold. Other marks stay around the tag. The tag is put back exactly as read, except that a `src` with signature
      parameters (`SIGNATURE_PARAM`: `token`, `x-amz-*`, …) of a tag tied through its verified Freshworks id becomes
      that attachment's page URL (`getAttachmentPageUrl`), as generated HTML does (below). Only the value of the `src`
      attribute itself changes: the attributes are read in order as the HTML tokenizer reads them, so ` src=` inside an
      earlier quoted value (an alt text) is left alone. A filename names the copy only when one attachment of the Jira
      issue has it, it is the copy transferred for that tag and the registry recorded it. The copy is the Jira
      attachment of the registry row that ties the tag through its verified Freshworks id, or the Jira attachment id
      `transferredDescriptionImages` recorded with the tag's key; an entry without that id (recorded before JFSHD-105
      stored it) names it only when the registry holds it without a Freshworks id, as the transfer of an image without
      provider metadata records it. Nothing is restored for a filename two attachments share or for a new upload under
      the copy's name (a second `screenshot.png`, or a replaced copy, would otherwise show the old image and never be
      transferred; with `syncAttachments` on a poll between the upload and the description edit sends the upload to
      Freshworks and records it in the registry, so a registry row alone does not prove the copy), for a copy two
      different Freshworks tags tie to, or for a tag Freshworks no longer holds. The registry ties both directions, so
      images embedded from Jira into Freshworks (Jira-origin pairs) are restored too. A restored tag maps back to the same
      placeholder, so restoring first does not change what the placeholder comparison decides; the JFSHD-100 check
      (`isLossyImageRendering`) gets the description before this step (previous entries), because it renders a tag
      by its alt and would hide a reorder of images without alt. A non-string value from a custom mapping skips this
      step.
    - **Compare in place or as written to Jira.** The descriptions are the same when the Jira rendering matches the
      Freshworks description in place (`imagesAsPlaceholders`) or as the Freshworks → Jira write leaves it in Jira
      (`descriptionAsWrittenToJira`: each tied image becomes the block placeholder `processFreshHtmlImagesForJira`
      writes, `transferredImagePlaceholder`, shared by both; the other images become placeholders as in
      `imagesAsPlaceholders`; the result takes `descriptionToAdf`, `embedInlineMedia` and `adfToHtml`). The second
      form is skipped when no image is tied or an image keeps no label (the round trip would turn it into text and
      lose its identity). A restored `[Image omitted]` image (§6) keeps no label with images off, or without alt, so
      the second form is also tried with the recorded omitted images of the Freshworks description as the
      `[Image omitted]` placeholders the write left in Jira (`omittedImagesAsPlaceholders`, only while Freshworks holds
      exactly the recorded images in their order), against the Jira description as it holds those placeholders. The
      in-place form stays: a native Jira image in a list item is a media node in Jira but would be text after the
      write. Change the transfer placeholder only through `transferredImagePlaceholder`.
    - **Convert only the Freshworks side.** Jira is compared as rendered, so every Jira change is an edit and is
      written: text, order, a paragraph merge or split, adding or removing a blank paragraph (maintainer decision,
      2026-12-01). The write is the description as Jira holds it, so a block the transfer split reaches Freshworks
      split, with the original tags in it.
    - **Freshworks → Jira with images off.** `freshToJira.ts` skips a description write when Jira already holds the
      Freshworks description with each `<img>` as its tied copy or, for an image the download policy rejected (§6), as
      its `[Image omitted]` placeholder (`jiraHoldsTransferredImages`, the same comparison). The placeholders are
      turned back into the Freshworks tags first (`restoreOmittedImages`, as `freshDescriptionToWrite` does); for a
      block the transfer split around a tied image, the recorded omitted images of the Freshworks description become
      the placeholders instead (`omittedImagesAsPlaceholders`, as in the second item), so the comparison as written
      to Jira applies. The rule preview from Freshworks applies the same
      skip (§10). Images off writes an `<img>` as `[Image: <alt>]` text, so without it a forced sync from Freshworks
      with no Freshworks change (a rule Resync after a restored Jira edit made Freshworks the side updated last under
      `LAST_WINS`, or any rule Resync under `FRESH_WINS`) replaced the copy's media node, the native image of a
      Jira-origin pair, or an `[Image omitted]` placeholder (an email signature logo, alone or next to a transferred
      image) with that text, dropped the recorded image lists, and the next Jira edit wrote the text over the
      Freshworks images for good. A genuine Freshworks change (text, an image added, removed, replaced or moved) still
      differs and is written; an image the registry ties to its copy keeps the copy's media node in that write
      (JFSHD-146, the JFSHD-104 entry below), the other images become text (Not covered (4)).
  - **Why:** the write gives each transferred image a paragraph of its own, so `<p>Text <img> text</p>` is stored in
    Jira as separate blocks (on Freshservice plus an empty paragraph, from htmlparser2 closing the `<p>` at the
    placeholder's `<p>`), while the in-place comparison keeps one block. The first forced Resync from Jira then wrote
    the description with no Jira change: with images on the block was split, the alt became the Jira filename and
    `data-id` was dropped; **with images off the `<img>` was replaced by `[Image: …]` text permanently**: the image
    left the Freshworks description, and every later comparison matched that text, so nothing brought it back. The
    Freshdesk editor's `<div><span><img></span><br></div>` block, two images in one block and a block styled bold
    were rewritten the same way, and where Jira keeps placeholder text instead of a media node (a list item, a table
    cell, a blockquote, a Freshdesk block styled bold) the image was replaced by text even with images on. A genuine
    Jira edit lost the image too: restoration existed only for `[Image omitted]` and only with images on, so an edit
    replaced a transferred image with `[Image: …]` text wherever Jira holds it as text, and everywhere with images
    off; with images on a media node was embedded again with the Jira filename as alt and no `data-id`, or, without
    metadata, as a private-note copy (§2, §4). With images off a forced Resync also wrote `[Image omitted]` text over
    a rejected image (§6). Restoring the tags is not enough on its own: the JFSHD-100 check saw restored tags by alt
    and hid a reorder of images without alt, a filename alone (or a registry row of the new file, once
    `syncAttachments` sent it to Freshworks) let a new Jira upload under the copy's name restore the old image, a
    `src` matched as text in the tag could be found inside an alt text, and with images off the next rule Resync from
    Freshworks turned the restored tag into text in Jira, also next to an `[Image omitted]` logo, and the preview
    from Freshworks showed a change that sync did not write (Rule, last item). A restored `[Image omitted]` image
    that keeps no label (any logo with images off, one without alt with images on), anywhere in the description,
    also turned the comparison as written off, so a forced Resync from Jira still wrote a split block once, in Jira's
    layout and on Freshdesk with its `<div>` blocks as `<p>` (Rule, second item).
  - **What it ignores:** only what the Freshworks → Jira write itself erases on the Freshworks side: the block split
    around tied images, blank paragraphs next to a top-level tied image, `<br>` or whitespace filler next to an image
    alone in its block, and what HTML → ADF → HTML cannot carry. Typed italic `[Image: <copy filename>]` text in Jira
    renders like the copy's media node (§3), so it is restored as the tag too.
  - **Not covered:** (1) an image that is neither tied nor a recorded `[Image omitted]` image and keeps no label
    (one without alt with images on, any with images off; e.g. an `<img>` without `src`, which the write leaves as
    `[Image: <alt or attached>]` text) in a description with a tied image: next to a tied image whose block the
    transfer split, anywhere in the description, the second form is skipped, so the first forced Resync from Jira
    writes once, in Jira's split layout with every original tag restored (on Freshdesk its `<div>` blocks as `<p>`);
    with images off a forced sync from Freshworks writes the description to Jira as before, each image as
    `[Image: <alt or attached>]` text, because `jiraHoldsTransferredImages` needs every image tied or recorded as
    omitted (traced through the code, not pinned by a test). An `[Image omitted]` logo is no such image (Rule,
    second item); (2) when Jira
    resolved no media id at the transfer (Jira Data Center, or a non-transient `getAttachmentMediaId` error), Jira
    holds the placeholder as italic text between blank paragraphs, so the first forced Resync of an image in its own
    block writes once, with the tag restored and those blank paragraphs added around it (traced offline through
    `freshDescriptionToWrite`, not pinned by a test); (3) where restoration stops (previous entry, remainders (2) and
    (3)) the placeholder is written as before; with images off a media node whose alt Jira dropped still becomes
    `[Image: <media UUID>]` text for good; (4) with images off a genuine Freshworks description edit still writes
    each image the registry does not tie (`registryTiedCopy`: an image tied only through a key recorded at the
    transfer, an `[Image omitted]` logo, a new image) to Jira as `[Image: <alt>]` text (images off transfers nothing)
    and drops the recorded image list, and a later Jira edit then writes that text over the Freshworks image (the
    JFSHD-100 remainder); an image the registry ties keeps its copy's media node since JFSHD-146 (the JFSHD-104 entry
    below);
    (5) with images on a forced sync from Freshworks writes the Jira description again, as before this fix, when an
    image is not tied (the next entry skips it when every image is): an image Jira holds as text in a list item gets
    blank paragraphs around its placeholder. The native image of a Jira-origin pair did not come back as a new Jira
    copy, as this item used to say: the real download policy rejects its page URL, so it became `[Image omitted]`
    text, the JFSHD-104 bug of the next entry (the JFSHD-105 harness accepted unverified same-origin downloads).
  - **Verified live** (2026-12-01, Freshdesk sandbox, `--image-next-to-text --edit-next-to-image`, see
    [Live Testing](live-testing.md#image-next-to-text-jfshd-105)): Jira Cloud keeps the spaces at the ends of the
    split text (`"… The app shows: "`, `" Please help."`) around the `mediaSingle`; an ordinary polling cycle in both
    directions after the transfer writes nothing to the pair; a Jira edit next to the image is written once, adds no
    note or file, and Freshdesk stores the re-sent original tag unchanged (`data-id`, `src` page URL, `alt`).
  - **Not verified live:** (1) the Freshservice trailing empty paragraph after a `<p>` (`--image-next-to-text` has not
    been run on Freshservice). If Jira drops it, its readback differs from the sent ADF that `storedJiraDescription` keeps,
    so the first ordinary Jira poll after the transfer already writes once (as before this fix), in Jira's layout
    with the tags restored. That write keeps the text and the tags, so the live check's `ordinary_polling` step finds
    it in the job's log run (`description` in `updatedFields`), not in its record comparison, and fails with
    `POLL_NOT_QUIET`; the step reads every job of the pair that finished after the creation job, also one that
    finished before the step started. (2) Whether Freshworks signs description `<img>` URLs anew on every read: a Freshdesk
    editor `?token=` image without attachment metadata has no verified id, so it is put back with the token it was
    read with, and if that token expires the image may break after a genuine Jira edit. Check: edit the Jira
    description of a pair whose Freshdesk description holds an image pasted in the editor, read the Freshdesk
    description again later, compare the token and see that the image still renders. (3) The forced Resync of an
    image next to text (it needs `--resync-whole-rule`, which resyncs every link of the rule) and images switched off;
    both are covered offline only, and the live readback above matches the shape the offline tests model. The forced
    resync of a description image alone in its block is verified live in both directions by the JFSHD-104 check
    (next entry).
  - **Visibility (§4):** a restored tag is copied from the field being written, so nothing new becomes visible; typed
    italic `[Image: <copy filename>]` text in Jira can at most repeat an image the description already holds. A
    signed `src` restored as `/helpdesk/attachments/<id>` opens only for signed-in agents (§3). The images-on path
    already wrote that URL on such an edit, and with images off the image used to become text; a requester who could
    open the `?token=` URL on the portal still cannot open the page URL.
  - **Check:** `src/tests/resyncTransferredImage.test.ts`:
    - quiet: an image next to text in one block (Freshservice `<p>`, Freshdesk `<div>`, image first, middle and last,
      images on and switched off after the transfer), Jira dropping the media alt (images on), and, on both platforms
      in both modes, the Freshdesk editor block, an image alone or next to text in a list item, a table cell, a
      blockquote, two images in one block and a block styled bold: the preview agrees, two forced Resyncs write
      nothing, no echo; a native Jira image in a list item stays quiet; an image next to text, also in a list item,
      with an `[Image omitted]` logo in a block of its own, next to text or in the same block (both platforms, a logo
      with alt and images switched off, a logo without alt and with alt with images on): the preview agrees and two
      forced Resyncs from Jira write nothing, and with images off rule Resyncs from Freshworks under `FRESH_WINS`
      write nothing to Jira;
    - genuine edits: a paragraph added in Jira is written once, uploads nothing, adds no private-note copy and keeps
      every original tag byte for byte (the preview shows the edit, then is quiet) for 13 shapes (those above, an
      image in its own block, inside a link, a span or bold text, in a heading next to text) on both platforms in
      both modes; also the same image twice, two Freshdesk `?token=` images with metadata (page URLs), a Freshdesk
      editor `?token=` image without metadata (kept as read), no provider metadata, and a Jira-origin pair with
      images off;
    - guards: edits next to a split image (a paragraph added, the text after it changed, images off) and blank-line
      edits (a blank paragraph before the media node, the Freshservice trailing empty paragraph removed) are written
      once and keep the tag; removal with images on and off (also of an image Jira holds as text in a list item, a
      table cell or a link) and replacement; two images without alt or with the same alt swapped, or one replaced by
      a second copy of the other, are written in Jira's order with the original tags and the preview shows it (both
      platforms, both modes); a copy replaced by a new Jira attachment of the same filename is not restored as the
      old image (with and without metadata, both modes, `syncAttachments` off and on, also with a poll that sends the
      upload to Freshworks before the edit, and with an image list recorded without Jira ids); an image list recorded
      without Jira ids still restores a copy without provider metadata; a Jira edit next to an `[Image omitted]` logo
      beside a split image (a blank paragraph before it, text after it, the logo moved to the top or removed) is
      written once, keeps the tags (the logo too, unless removed) and the preview shows it (both platforms, images off
      and on);
    - images off, Freshworks → Jira: after a Jira edit, two rule Resyncs from Freshworks write nothing to Jira, the
      preview from Freshworks agrees and the next Jira edit keeps the `<img>` (an image in its own block, next to text,
      in a list item, an `[Image omitted]` logo alone, next to a transferred image and next to an image inside a block
      of text, and a Jira-origin pair, both platforms); under `FRESH_WINS` rule Resyncs right after the creation write
      nothing; guards: a Freshworks change next to the logo (text, the logo removed, replaced or added twice, the images
      reordered, an image added) is written and the preview shows it;
    - unit tests: `descriptionAsWrittenToJira` equals the real write's output for 13 shapes; `restoreTransferredImages`
      (where Jira holds the placeholder, what it leaves alone, the signed-URL rule, ` src=` inside an earlier alt,
      title or class value, single-quoted, unquoted and uppercase `src`); `omittedImagesAsPlaceholders` (order, count,
      an image gone or added); `freshDescriptionToWrite` for the split shapes as stored, their false positives (text, a
      paragraph added, removal, replacement, reorder, blank paragraphs, no tie) and the restoration limits (shared
      filename, a new upload under the copy's name also when the registry recorded it, an entry without the Jira id,
      two tags, tag gone, alt dropped);
    - `src/tests/descriptionRejectedImages.test.ts`: with images switched off after the creation, a forced resync
      writes no description and a Jira text edit keeps the original image (both platforms).
- **A Jira image the Jira → Freshworks transfer embedded in Freshworks stays a Jira image on a Freshworks → Jira write (JFSHD-104).**
  - **Rule:** the Freshworks → Jira update skips the description when Jira already holds each `<img>` as its tied copy
    (`jiraHoldsTransferredImages`), with `syncInlineImages` on and off, and the rule preview applies the same skip
    (§10). Where `processFreshHtmlImagesForJira` would write an image the download policy rejects as `[Image omitted]`,
    an image the registry ties by its verified Freshworks id (`registryTiedCopy` in
    `src/services/sync/descriptionImageSync.ts`: `data-id`, a ticket attachment URL or the id in an attachment URL; the
    one Jira attachment with the copy's filename, and the copy of that registry row; a key recorded at a transfer never
    ties here) becomes the copy's block placeholder (`tied` option, `tiedCount`). `buildJiraDescriptionAdf` embeds it
    only when the current Jira description shows that attachment (§4); nothing is downloaded, and `media` and
    `transferredDescriptionImages` do not list it.
  - **Why:** the transfer embeds the copy as `<img src="<origin>/helpdesk/attachments/<note attachment id>" alt="<Jira
    filename>">` without `data-id`, and the note attachment is not a ticket attachment. With images on, that tag had no
    provider metadata, the download policy rejected its same-origin URL without a request (§6), and it became
    `[Image omitted]`: the first forced Freshworks → Jira resync, a rule resync choosing Freshworks, or any Freshworks
    description edit replaced the **source** issue's image with that text (seen live on Freshdesk on 2026-12-06,
    FS-630 / #652, by the JFSHD-104 live check). The registry row that ties it existed, but only the comparison helpers
    read it.
  - **Rule (JFSHD-146):** with `syncInlineImages` off the same tie applies to a genuine Freshworks description edit:
    `tiedImagesAsPlaceholders` (`src/services/sync/inlineMediaEmbedding.ts`) replaces each `<img>` that
    `registryTiedCopy` ties with the copy's block placeholder, without a download, and `buildJiraDescriptionAdf` runs
    with no uploads, so it embeds the copy only when the current Jira description shows it (§4). Other images still
    become `[Image: <alt>]` text (the JFSHD-105 "Not covered (4)" above). Images off means "transfer nothing", not
    "turn images Jira already shows into text": before this, such an edit wrote `[Image: <alt>]` text over the copy,
    which for a Jira-origin pair is the source image (maintainer decision, 2026-12-07).
  - **Known remainder:** pairs damaged before the fix keep `[Image omitted]` in Jira until the image is put back there by hand; later
    resyncs stay quiet and the visibility guard does not re-embed it. A copy the current Jira description no longer
    shows is written as italic `[Image: <filename>]` text; registry rows without a Freshworks id do not tie, and
    neither does a copy when another Jira attachment has its filename (such an image still becomes `[Image omitted]`
    on a Freshworks edit, as before). A tied image that Jira holds only as italic text (no media id resolved at the transfer) is no longer
    rewritten by a forced resync.
  - **Verified live** (2026-12-06, Freshdesk sandbox, `--media`): with the fix, two forced resyncs from the target back
    to the source left both descriptions byte-identical and wrote no `description` for a Jira-origin pair (FS-633 /
    #655) and a Freshworks-origin pair (FS-634 / #656); without it the Jira-origin pair lost its image (FS-630 / #652).
    A negative control without the JFSHD-103 tie (`transferredImageLabels` tying nothing) failed both checks with
    `RESYNC_NOT_QUIET`: the Freshworks `<img>` of the Freshworks-origin pair was rewritten (FS-637 / #659).
  - **Check:** `src/tests/jiraOriginImageResync.test.ts` (`registryTiedCopy` ties and refusals; both platforms, with the real download policy: forced
    resyncs through the per-pair route and rule resyncs under `FRESH_WINS` write nothing, the preview agrees, a
    Freshworks edit next to the image keeps the source media node with images on and off, with images off a copy Jira
    no longer shows is not embedded again and an untied image added in Freshworks becomes text),
    `src/tests/resyncTransferredImage.test.ts` (images off: a Freshworks text edit keeps a Freshworks-origin copy as its
    media node and writes an `[Image omitted]` logo as text), the JFSHD-104 live check
    (`jira_description_inline_on_create`, [Live Testing](live-testing.md#attachments-and-inline-images)).
- Freshworks renames uploads (e.g. spaces → `_`); compare filenames with the normalised form used
  in `commentSync.ts` (`comparableFilename`).
- Jira comment inline delivery matches native ADF media to the exact source attachment and checks
  the owning Freshdesk conversation's visibility before reusing a file. Persist an incomplete
  embedding state so a failed edit can resume on the same note. Freshdesk serializes plain paragraph
  tags as divs and normalizes line breaks. Allow these changes when comparing note bodies and preserve
  edits to the text, formatting, or image URLs. Test reuse and interrupted edits independently of
  description embedding.
- Both Freshservice and Freshdesk serve `/helpdesk/attachments/<id>` only to signed-in users (302 to login
  otherwise; unknown ids 404; verified live on Freshdesk 2026-11-23 and on Freshservice 2026-12-16, where an API key
  does not open the page either). Requesters on the portal may not see such images; see §4. The live runner's `--media`
  gave the outcome `inline` for Jira comment and description images on Freshservice on 2026-12-15 and 2026-12-16, with
  two quiet forced resyncs of the description.
- Freshdesk also issues `/inline/attachment?token=…` URLs. A sandbox request with a valid token
  reached the image without a session. Treat these URLs as file credentials. Use the attachment
  page URL for generated HTML and keep tokenized URLs out of logs. To check visibility, inspect
  what a requester can see or obtain in the portal, including any private attachment references
  in public content. Test a copied token separately from the attachment page URL.

## 4. Visibility of transferred content

- Jira → Freshworks attachments are uploaded as **private** notes (`addAttachmentAsNote`). Embedding
  such an attachment in a public field (e.g. the ticket description) may show the image to agents
  but not to requesters on the portal — verify on a live instance when relying on it.
- **Never resolve user-typed text against provider content.** A `[Image: X]` placeholder is plain text
  a requester can type. Matching it against arbitrary Jira issue attachments lets a Freshworks user pull
  any attachment into the Jira description and, via J→F, into the public ticket description. Placeholders
  may only resolve to images that are already in the current Jira description or were uploaded by the
  same sync run; Freshworks attachments may only be taken from notes carrying our side-effect marker,
  never matched by filename across all conversations.
- Description images are transferred under `syncInlineImages` alone (like comment inline images), even
  when `syncAttachments` is off; only images referenced in the description are transferred.
- **Freshworks → Jira private notes carry their media.** Jira Service Management shows issue
  attachments on the customer portal only when they are part of a public comment/message
  (maintainer-confirmed 2026-11-26). Private Freshworks notes are synced as internal Jira comments
  (only with `syncInternalNotes`) together with their inline images and files, so do not suppress
  private-note media in this direction. Regular files of private and unknown-visibility conversations
  are copied only with `syncInternalNotes` and withheld otherwise; bot-authored and pairing
  conversations stay excluded, and exclusion takes precedence when the same attachment ID also occurs
  in the ticket's attachment list.
  - **Check:** `inlinePrivacy.test.ts` and `inlineMediaComments.test.ts` (private-note image uploaded and
    embedded in an internal comment), `descriptionInlineImages.test.ts` (private-note file copied with
    `syncInternalNotes` on, withheld off; bot/pairing files withheld).
- **Never post a marker-only note; an image added by a comment edit goes to the same note (Freshdesk and Freshservice).**
  Verified live on both a Freshdesk and a Freshservice sandbox 2026-11-26 (Freshservice wraps the response as `{ conversation }`, which `updateNote` unwraps): `PUT /api/v2/conversations/{id}` as `multipart/form-data`
  with `body` and `attachments[]` **appends** the files to the existing note (HTTP 200, the response is the
  conversation with the full `attachments` array, privacy unchanged); a second multipart PUT appends again
  and a later JSON `PUT {body}` keeps every attachment. So when an already-synced Jira comment gains an inline
  image, `syncJiraCommentsToFresh` uploads it to the comment's own note through
  `freshClient.updateNote(id, body, files)` (no capability gate), then embeds it
  with the usual body edit. No text is added for the upload.
  - **Why:** the earlier delivery created a second note whose body was only
    `[###jira-sync-hub:comment|…inline…]`. For a public comment that note was public (the requester saw a
    technical marker), and it was posted even with `technicalSignaturesEnabled: false`.
  - **Recovery:** the upload is reserved with `deliverSideEffect` (`COMMENT_INLINE_JIRA_TO_FRESH`, source
    `<commentId>:<attachmentId>`); the reservation stores the note's attachment IDs from before the upload. Only a
    file of that note that appeared afterwards and is not recorded in `synced_attachments` for anything else can be
    the upload. How it is bound depends on what is known about the PUT:
    - **Applied** (response received in this run, or a result stored on the reservation): the sole such file is
      bound whatever its stored name, so a provider rename cannot hide the upload and cause another one on each
      later edit; the source's `comparableFilename` only chooses among several, and two candidates fail closed.
    - **Unknown** (pending reservation without a result): a file is adopted only when its `comparableFilename`
      matches the source. Nothing proves that a differently named new file is ours, so it is never adopted.
    An appended file cannot be told apart by a marker, so never widen this to "any attachment with that name". A
    pending reservation whose marker is the old comment marker is still recovered through its marker note, never
    uploaded again.
  - **Failure handling:** a 404 on the multipart update is the deleted-note case (new hash recorded, `SKIPPED`
    log, reservation released), like a 404 on the body edit. A 5xx/timeout leaves the reservation pending; a retry
    that finds no matching file fails closed with "outcome unknown", naming the note and filename to inspect (no
    marker exists on the provider).
    - **Delayed auto-release** (`FRESH_NOTE_UPLOAD_RELEASE_MS`, 5 minutes from `side_effect_intents.created_at`,
      this path only): once the reservation is that old and a successful re-read of the note shows **no** new
      unrecorded file at all, the reservation is deleted and the upload is repeated in the same run. A failed
      listing releases nothing, and neither does a note listed without an `attachments` array (an unknown list is
      not an empty one; releasing then would duplicate an applied upload); a re-read without the note releases
      the reservation and takes the deleted-note path. A `created_at` that cannot be parsed counts as young. Why the delay: releasing at once would allow a duplicate public upload when the provider applied the
      request late. A new file under another name blocks the release as well (it may be the late upload, renamed),
      so that one case still waits for an operator to remove the `side_effect_intents` row.
    - **Definitive rejection** (`FRESH_NOTE_UPLOAD_REJECTIONS`: HTTP 400, 413, 422 on the multipart PUT, e.g. the
      attachment size limit, which counts all files of the note and is 40 MB on Freshservice and 25 MB on the tested
      Freshdesk account, §44; an image over the 25 MiB download cap is treated the same way, before any request): the
      comment is not failed. The image keeps its text placeholder, the body edit still
      runs, one `SKIPPED` log names the Jira comment, filename and status, and the comment is finished
      (`inline_media_complete`), so sweeps do not retry it; a later edit of the comment tries the upload again.
      `deliverSideEffect` has already deleted the reservation, and **no `synced_attachments` row is written**: a
      row with a null Freshworks ID makes `isAttachmentSynced` true, which would stop
      `syncJiraAttachmentsToFresh` from ever delivering the file and, for a private comment, drop it from
      `missing` for good. 401/403/429/5xx/network errors still fail the comment for retry. The create branch ends in the
      same place since JFSHD-192: a new note whose files are refused (HTTP 400/413/422 or over the cap) is posted again
      as text only and the images are appended one by one through this branch (§44).
  - Marker notes created by the earlier delivery are not removed on either platform.
  - **Check:** the `Freshdesk:` and `Freshservice:` cases in `freshInlineImages.test.ts` (same note, no extra
    note or marker, crash after the accepted upload, pre-existing same-named file, renamed upload with a known and
    with an unknown outcome, foreign new file next to an applied upload, file recorded for another attachment,
    deleted note, unknown outcome before and after the release delay, failed re-read, re-read without an
    attachment list, unreadable timestamp, rejected upload (400/413/422 skip, 401/403/429 fail), visibility) and the
    `updateNote` case in `freshClient.test.ts`.
- **Internal Jira attachment filtering (`syncOnlyPublicAttachments`):** reuse `isJiraCommentInternal`
  (`src/services/sync/commentSync.ts`) rather than ad-hoc flag checks—restricted comments (`visibility`,
  including `visibility.type === 'role'`) are always internal even when `jiraUnflaggedCommentVisibility`
  is `PUBLIC`, and unflagged comments follow `jiraUnflaggedCommentVisibility`. Resolve Jira Cloud ADF
  media UUIDs through `resolveJiraMediaAttachments` / `jiraClient.getAttachmentMediaId` and match
  comment text with exact ID/filename boundaries (`containsExactId`, `containsExactFilename`), never
  raw JSON substring matching against `JSON.stringify(comment.body)`.
  - **Check:** verify in `attachmentVisibility.test.ts` that a role-restricted comment's attachment
    is withheld under `jiraUnflaggedCommentVisibility: 'PUBLIC'` and that a Cloud ADF media UUID in
    an internal comment resolves to and excludes the underlying attachment.
- **Embedded media of any type travels with its comment.** Jira holds a file of a comment or description as a `media`
  node whether or not it is an image. Under `syncInlineImages` the comment pass sends all of them with the comment's note
  (a public comment: with its public note), and the description pass uploads them in a private note, both also with
  `syncAttachments` off. `syncAttachments` and the attachment pass are not the only way a file crosses.
- **An unmatched file of an internal comment holds back the other files (`syncOnlyPublicAttachments`).** The check reads
  the `media` and `mediaInline` nodes of internal comments (`collectAdfMedia(doc, true)`; the comment and description
  passes still read `media` only, so a public note does not start carrying new files). When a node matches no attachment
  of the issue (no ID or `alt` match, and no attachment has its media UUID), only files that a public comment, the Jira
  description or the field mapped into the ticket description embeds (a node matched to exactly one attachment) are copied.
  Every other file gets one `SKIPPED` Activity log entry (`hasLogMessage`) and no ledger row, so a later pass copies it once it
  is embedded publicly or the node is gone. An external image has no ID: its URL and `alt` are read like text, so one that
  names an attachment holds that file back, and it never counts as unmatched.
  - **Why:** the unmatched node can stand for any file of the issue, and a copy cannot be taken back. A file name typed in
    a public comment releases nothing, because a requester can type it.
  - **Known remainders (accepted):** unrelated files are held back too. The node of a deleted attachment stays in the
    comment and triggers this. A file that the description or a public comment embeds still crosses through those passes,
    even when an internal comment refers to it. Jira leaves a comment the connection's account may not read (restricted to a
    role it lacks) out of the list, while its file stays in the attachments of the issue, so that file is copied; the data
    visibility report states this condition. When Jira gives no media UUID for both the file the `alt` names and the file
    the node really shows, the `alt` counts, so the second file is not held and not logged. After a refusal it crosses only
    if Jira stops refusing in between, because its download address is the refused one; an answer without a recognizable
    UUID (not seen on Jira Cloud) does not stop it.
  - **Check:** `attachmentVisibility.test.ts`, the parity test in `dataVisibility.test.ts` and the pass counts in
    `traceAttachments.test.ts`. Seen on a live Jira Cloud (2026-12-23): `mediaInline` comes without `alt`, with the media
    UUID of the attachment.
- **The media UUID of a node decides before its `alt`** in this check. The `alt` can be the name of another file, because a
  user can edit it. The attachment the `alt` names counts only when it has the node's UUID, or when no attachment has it and
  Jira gives no UUID for the named one; an internal comment's `alt` always holds the named file back as well. A lookup that
  Jira refuses with a definite 4xx (404, for example) leaves only that attachment without a UUID; 401, 403, 408, 429, 5xx and
  network errors fail the pass. The check looks up UUIDs only while a file without a ledger row is not held back by its name
  or by comment text: a held file never gets a ledger row, so without this every pass of a settled pair would ask Jira, and a
  lasting 403 would fail it for nothing. A file held only by its UUID or by an unmatched node still needs the lookups on
  every pass. `resolveJiraMediaAttachments`, which the comment and description passes use, still takes the
  `alt` first.
- **The data visibility report asks the engine's rules; it does not restate them.** `src/web/dataVisibility.ts` takes
  the visibility of a comment, its switch and the image and file holds from `src/services/sync/contentVisibility.ts` and
  the description from `findPreferredFieldMapping`. A restricted or unflagged comment has no file or image row of its own,
  so those rows say on which side it counts, and a cell whose source can still cross in some case is never "Not copied". A
  new option or rule that changes who sees a copy, or whether it is
  written, changes `contentVisibility.ts` (or `fieldMapping.ts`) and the report in the same change.
  - **Why:** an administrator enables a rule on the strength of the report; a copy of the rules would drift from what a
    sync does, and a wrong "not copied" or "private" hides a disclosure.
  - **Known remainders:** portal settings, project permissions and issue security are not read; size limits, trigger
    filters and the filters on sync-account messages are not shown.
  - **Check:** `src/tests/dataVisibility.test.ts` (parity with the real passes for every combination of the options and
    every kind of comment, and with the mappers for competing description rows) and
    `src/tests/dashboardDataVisibility.test.ts`.

## 5. Creation snapshots and recovery

- **Creation snapshots must match polling shapes:** when `jiraToFresh.ts` or `freshToJira.ts` saves
  initial target baselines on creation, build `customFields` with the same extraction functions as
  polling (`extractFreshCustomFields` and `extractJiraCustomFields`), and resolve Jira `priority` from
  the readback's `priority.name` (falling back to the mapped priority name/id only when absent).
  Never store raw `mappedCustomFields.custom` / `standard` or unextracted payload shapes in the
  snapshot, or the next poll will see a diff and echo/overwrite fields.
- **Deferred recovery (`recoveredCreation`):** keep `pendingCreationRecovery` until reconciliation so
  reverse polling cannot echo the earlier create payload. A recovered Jira issue uses the baseline
  saved before the create call and adds the resolved Jira key to mapped fields. Leave source checksums
  unset until reconciliation. When the saved baseline is missing, pause automated field writes in
  both directions and require explicit direction selection through manual sync. Rebuilding that
  baseline from the current Freshworks ticket can turn a newer source edit into a false conflict.
  - **Check:** `src/tests/concurrentOperations.test.ts` takes the recovery through a restart (JFSHD-153): the process is
    killed once the provider stored the record (a discovery job in both directions, a migration item), the database
    file is opened again, and the rerun links the record by its marker without a second create. An unlinked target
    discovered before its source job reruns waits (`guardPendingCreationTarget`) and creates nothing.
- **Recovering the initial Jira status:** use Jira issue history to distinguish workflow defaults from
  later transitions. Status names vary by workflow and language. Preserve a detected Jira status
  change. If history is unavailable, leave the status unchanged on both sides and log the skipped
  transition. Only complete history can confirm that the pending initial transition is safe.
  - **Check:** exercise lost responses with a custom initial status, a user transition, missing history,
    a mapped Jira key, and a legacy intent without a snapshot. Verify that polling in both directions
    leaves legacy fields intact and that explicit manual selection resumes synchronization.
  - **Known remainder:** when a newer Jira edit makes `LAST_WINS` suppress the follow-up of a recovered
    Freshworks → Jira creation, the initial Jira transition is skipped, and the next Jira poll writes the workflow
    default status to Freshworks (for example Pending becomes Open). Seen in the `descriptionPlaceholderEcho`
    variant (b) harness (lost creation response, then a Jira retitle); not fixed.
- **The run that completes a recovered creation ignores the filters of the creating side (JFSHD-98):**
  - **Rule:** when `pendingCreationRecovery` names the handler's own direction (`freshToJira.ts` with
    `FRESH_TO_JIRA`, `jiraToFresh.ts` with `JIRA_TO_FRESH`), that run does not apply the trigger filters
    (`all` + `synced`) of its source side, and in `jiraToFresh.ts` not the `filterJiraJql` check either. A
    mismatch is logged once as a `SKIPPED` entry "Trigger filters (synced) not applied: ..." and/or "JQL filter not
    applied: ..." (one entry per filter that does not match), and the run goes on through the normal reconciliation (conflict policy, snapshots), which
    clears the flag. A pair in review (`creationRecoveryNeedsReview`) gets the bypass only on an explicit
    `resumeCreationRecovery` run; without one the filters apply as before and the review gate stops the pair.
    The opposite direction never gets the bypass: it still throws "awaiting ... creation recovery" (or, for a
    pair in review on the Jira side, is filtered as usual). Rule enablement and direction still apply.
  - **Why:** the record passed the creation filters when the create was sent; this run is the second half of
    that creation. When it returned early on a filter, the job completed, nothing ever cleared the flag, and the
    opposite direction failed on every active sweep (5 attempts, `FAILED`, alert, about 90 a day per pair).
  - **Consequence for operators:** removing the label or tag (or changing any filtered field) to freeze a pair
    does **not** stop the completion write of a creation that was already sent. The follow-up writes once
    (fields subject to `LAST_WINS` / `JIRA_WINS` / `FRESH_WINS`; enabled comments, attachments and sub-tasks of
    that run flow as well, with the usual visibility rules — tested for public comments in both directions;
    attachments and sub-tasks run in the same resource step but are traced from code only);
    afterwards the filters apply again as usual. A retry bypasses (and logs) again only if the follow-up failed
    before its field reconciliation saved the link. Once the flag is cleared (for example when only comment or
    attachment delivery failed), the retry applies the filters again, so those resources wait until the record
    is back in scope. The JQL is still evaluated in the bypassed run (only to log the mismatch), so a JQL
    evaluation error still fails that run and it is retried.
  - **Upgrade:** pairs that already carry `pendingCreationRecovery` when this version is deployed are completed
    by the next own-direction sweep, including comments and attachments added since they left the filter.
    Operators who froze such a pair on purpose should inspect the "awaiting ... creation recovery" `FAILED` jobs
    before upgrading.
  - **Check:** `src/tests/recoveryFollowupFilters.test.ts` (both directions, trigger filter and JQL, logged
    once, no echo writes in either direction afterwards, a newer Jira edit kept under `LAST_WINS`, filters
    still applied to ordinary pairs, to the opposite direction — including an explicit resume from Jira of a
    pair in review — and to a pair in review without a resume; a public comment added while out of scope is
    delivered once by the completing run in both directions and not again by later polls).
  - **Known remainders (not covered by this rule):** the rule direction switched to the opposite one-way
    before the follow-up (the owning handler returns before the filters; the other side throws on every sweep
    until the direction is switched back); the source record deleted while the recovery is pending; a follow-up
    that keeps failing permanently (for example Jira answers 400); an *unlinked* started creation whose source
    leaves the `newItems` scope between the lost POST and the retry (filtered before `createWithRecovery`, so
    the intent stays unresolved and the created record unlinked); a follow-up that clears the flag through conflict
    suppression writes no log entry. The rule preview (`rulePreview.ts`) does not model creation recovery at all (neither
    this bypass nor the "awaiting" throw), so for a pending pair it can report a filter `SKIP` for a run that writes.

## 6. SSRF and unverified inline image URLs

- **Freshdesk regional attachment links may use `<tenant>.attachments-<region>.freshdesk.com`.**
  Freshdesk returned this form for a private note attachment in the sandbox. The downloader
  accepts it for the configured Freshdesk tenant over HTTPS with public-address DNS pinning and
  without an API key. Check the matching tenant, unrelated hosts and outbound credentials in
  `attachmentDownloader.test.ts`.

- **Freshdesk native-editor inline images bounce through the tenant origin.** Verified live 2026-11-26:
  `<img src="https://eucattachment.freshdesk.com/inline/attachment?token=<JWT>" data-id="…">` redirects
  (302) to `https://<tenant>.freshdesk.com/inline/attachment?token=…` (the configured origin) and then to a
  signed `<tenant>.attachments-<region>.freshdesk.com/data/helpdesk/attachments/...` URL (200). The note's
  `attachments` array is empty, so no provider metadata matches the `data-id`. The downloader therefore has one
  narrow exception (`freshInlineTokenHop`): for `provider === 'fresh'`, a configured-origin URL whose raw
  path is exactly `/inline/attachment` (no dot segments, encodings or `//`), HTTPS, default port, no userinfo,
  host ending `.freshdesk.com`/`.freshservice.com`, is an uncredentialed, DNS-pinned public hop. It never gets
  `Authorization`, is allowed after leaving the origin, and does not clear the left-origin state, so any other
  same-origin path is still rejected. Never log the token or signed query. The live runner cannot reproduce
  this (API-created notes always carry attachments plus `data-id`, and Freshservice drops the `src` of a `data:` image
  sent through the API); check it by pasting an image into a note in the UI. Tests: `attachmentDownloader.test.ts`
  (inline token cases).
- **Freshservice native-editor inline images skip the tenant hop.** Verified live 2026-12-16 with images pasted into a
  ticket description and a private note: the `<img>` has the same form
  (`https://eucattachment.freshservice.com/inline/attachment?token=<JWT>` with a `data-id`, and an empty `attachments`
  array), but it redirects (302) straight to the signed
  `<tenant>.euc-attachments.freshservice.com/data/helpdesk/attachments/...` URL (200). Both images reached Jira
  byte-identical, the description's in the description and the private note's in an internal comment. Only the `euc`
  region was seen.

- **Freshdesk ticket-level attachments use path-style regional S3, conversation attachments do not.**
  Files in a ticket description (`GET /api/v2/tickets/<id>` → `attachments[].attachment_url`) are
  `https://s3.<region>.amazonaws.com/<prefix>-cdn.freshdesk.com/data/helpdesk/attachments/...`
  (seen: `s3.eu-central-1.amazonaws.com/euc-cdn.freshdesk.com`), while conversation attachments use
  `<tenant>.attachments-<region>.freshdesk.com`. The downloader accepts only path-style S3 (global or
  `s3.<region>` endpoint, never virtual-hosted or dualstack) whose first path segment is a Freshworks CDN
  bucket followed by `/data/helpdesk/attachments/`, with no encoded `%2f`/`%5c`/`%2e`/`%25`, and never
  sends credentials. S3 bucket names are first-come and not domain-verified, so never allow a wildcard
  `*-cdn.freshdesk.com` bucket: only the known data-center prefixes (`euc`, `ind`, `aus`, `mec`) or the
  unprefixed `cdn.*` buckets. A new region needs an explicit addition after a live check. Check the S3
  cases in `attachmentDownloader.test.ts`.

- **Never send provider credentials to unverified `<img>` `src` URLs:** HTML descriptions and
  conversation notes come from requesters. In `InlineImageService.processFreshHtmlImagesForJira`
  (`src/services/sync/inlineImageService.ts`), only URLs backed by provider attachment metadata on the
  current ticket/conversation (`data-id` or exact `attachment_url`/`content_url`/`url` match) may use
  credentialed downloads; any unverified `src` must pass `{ allowCredentialed: false }` to
  `freshClient.downloadAttachment` (and reject Freshworks API attachment paths outright via
  `isFreshApiAttachmentUrl`), so a requester-supplied same-origin URL cannot exfiltrate API keys or
  hit authenticated endpoints.
  - **Check:** `attachmentDownloader.test.ts` and `inlineAttachmentMetadata.test.ts` assert that
    unverified `src` passes `allowCredentialed: false` and same-origin Freshworks URLs are rejected.

- **One rejected external image must not block a note.** In the comment path
  (`renderJiraCommentBody` passes `{ omitRejected: true }`), an unverified image rejected by the download
  policy (email-signature logo on an external host, quoted `/helpdesk/attachments/<id>`, an unverified
  `/api/v2/attachments/<id>`) degrades to `[Image omitted]` and the comment is delivered. The URL is
  still never downloaded. Images with verified metadata and transient errors (timeouts, DNS, HTTP)
  still fail so the job retries. An image over a size limit no longer fails the comment: it becomes `[Image omitted]`
  too, with one `SKIPPED` log (§44). Why: the rejection used to throw for the whole note, so it never reached
  Jira and failed on every sweep.
  - **Check:** the `omitRejected` tests in `inlineImageUrls.test.ts` and the pipeline test in
    `inlineMediaComments.test.ts`; `isAttachmentPolicyRejection` matches only pre-fetch policy errors.

- **One rejected external image must not block a description, and must not be lost in Freshworks.** The
  three description call sites of `freshToJira.ts` (creation, `pendingJiraDescription` repair, update) pass
  `{ omitRejected: true }` too. Jira gets `<em>[Image omitted]</em>` at the image's position, for an image over a
  size limit as well (one `SKIPPED` log, §44); allowed images are still uploaded and embedded. The guard `No inline images transferred` now fires only when nothing was
  transferred **and** nothing was omitted (e.g. an `<img>` without `src`), so a description holding only rejected
  images is written and `pendingJiraDescription` is cleared.
  - **Why it used to matter:** a ticket created from an email with a signature logo created the Jira issue with
    `[Image: <alt>]` text and the creation marker left in it, then failed on every poll with
    `Failed to transfer Freshworks description images`; the link kept `pendingJiraDescription`, so Jira →
    Freshworks threw `awaiting Jira description image recovery` as well and comments/attachments never ran. On a
    linked ticket every update failed with `Attachment host rejected` before any field was written.
  - **Representation:** plain placeholder text, never a link. The rejected URL is requester-supplied and may
    carry a token or signature; it is not written to Jira, and never logged.
  - **Echo (§1):** the Jira baseline is the written/readback description (with the placeholder), the Freshworks
    baseline the original HTML, so both polls see no change. Without more, a *forced* Jira → Freshworks write
    (`RESYNC_LINK`, manual sync) or a genuine Jira edit would send the placeholder back and replace the customer's
    `<img>` with text (§3). Therefore the link records `metadata.omittedDescriptionImages` (document order,
    `omittedImageKey`: SHA-256 of the `data-id`, else of the URL without signature parameters; a digest because the
    URL may carry a secret in a parameter that is not stripped) with every Freshworks → Jira description
    write, and `jiraToFresh.ts` calls `restoreOmittedImages` (through `freshDescriptionToWrite`, with
    `syncInlineImages` on and off) before comparing or writing: each placeholder is replaced by the exact tag found
    in the *current Freshworks description*. A forced sync then compares equal and writes no description; a genuine
    Jira text edit reaches Freshworks with the original `<img>` tags.
  - **Marks around the placeholder:** an image inside `<b>`, `<u>`, `<s>` or a link (a bold signature block with a
    logo) makes `htmlToAdf` give the placeholder those marks as well, and `adfToHtml` nests the tags in mark order
    (`<em><strong>[Image omitted]</strong></em>`). `restoreOmittedImages` therefore accepts the italic placeholder
    inside any balanced run of `em`/`strong`/`u`/`del`/`a` tags and keeps the other tags around the restored image.
    Never match one fixed nesting: our own converter produces the others.
  - **URL that differs on every read** (tracking pixel with a cache-buster outside the `stableImageUrl` list): the
    Freshworks description then looks changed on every poll. When nothing was transferred and the Jira description
    already equals the text to write, the update path writes nothing and only refreshes the recorded keys.
  - **Defined lossy remainder:** restoration happens only when the number of placeholders in the Jira description
    equals the recorded list and every recorded image is still in the Freshworks description. If a Jira user deletes
    a placeholder or removes its italic, if the image sat inside `<code>`/`<pre>` (ADF code cannot be italic), or if
    the image's URL changed again between the last Freshworks → Jira run and the Jira → Freshworks write, nothing
    is restored and the Jira description is written as it is: remaining placeholders become `[Image omitted]` text
    in Freshworks. Never guess which image a placeholder stands for (no positional matching). A link around the
    image keeps only its `href` (as any link through ADF).
  - **Visibility (§4):** a restored tag is copied from the field being written, so nothing new becomes visible; a
    user-typed `[Image omitted]` can at most move an image that is already in that description.
  - **Not covered:** `syncInlineImages: false` still writes `[Image: <alt>]` text without restoration when the
    Jira description was edited (an unedited one is dropped by `isLossyImageRendering`, §3). A transferred
    (allowed) Freshworks image next to the rejected one is put back as its original tag by
    `restoreTransferredImages` (§3, JFSHD-105), with images on and off, unless a §3 limit applies (Jira dropped the
    media alt, two Jira attachments share the copy's filename, two different tags tie to one copy); then it follows
    §3 (with images on the copy is embedded again where it can be resolved, otherwise and with images off it becomes
    `[Image: …]` text). When the transfer split the transferred image's block and the rejected image keeps no label
    (images off, or no alt), anywhere in the description, the comparison as written to Jira takes the rejected image
    as its `[Image omitted]` placeholder (`omittedImagesAsPlaceholders`, §3 JFSHD-105), so a forced Resync from Jira
    writes nothing there either; it used to write the description once, in Jira's split layout. Before JFSHD-105
    `restoreOmittedImages` ran only with images on, so a forced Resync after `syncInlineImages` was switched off
    wrote `[Image omitted]` text over the logo. With images off a forced sync from Freshworks with no Freshworks
    change also leaves the placeholder (and a transferred image's copy) in Jira (`jiraHoldsTransferredImages`, §3
    JFSHD-105); it used to write `[Image: <alt>]` text over it and drop `omittedDescriptionImages`, and the next Jira
    edit then wrote that text over the logo for good.
    Re-sending an external `<img>` to Freshworks is not verified live (the fakes return it as stored; the baseline
    is taken from the response either way).
  - **Check:** `descriptionRejectedImages.test.ts`, both platforms, with the real download policy: creation, update,
    mixed, repair of a stuck link, round trip without writes/uploads/downloads, Jira text edit (also after an
    update and after a repair), forced resync, image inside `<b>`/`<u>`/`<s>`/`<a><strong>`, changing URL, keys
    without URLs, mixed description after a Jira edit, deleted placeholder, `syncInlineImages` switched off after the
    creation (forced resync and a Jira text edit); `resyncTransferredImage.test.ts` (images off: rule Resyncs from
    Freshworks keep the placeholder, alone and next to a transferred image; next to an image whose block the transfer
    split, in another block or the same one: forced Resyncs from Jira write nothing, images off and on, and Jira edits
    next to the placeholder are still written). `inlineImageUrls.test.ts` covers all four
    `isAttachmentPolicyRejection` messages.

## 7. Creation recovery error classification

- **`createWithRecovery` must reject local pre-flight 400s and HTTP 405/413:** in
  `src/services/sync/creationRecovery.ts`, inspect `err?.response?.status ?? err?.status` and mark the
  `creation_intents` row `rejected = 1` for `[400, 401, 403, 404, 405, 413, 422, 429]`. Local
  pre-flight validation errors (e.g. `{ status: 400 }` thrown before an Axios call, without
  `err.response`) and HTTP `405`/`413` from providers are definitive rejections; treating them as
  uncertain would leave the intent permanently stuck in manual recovery even though no POST
  succeeded.
  - **Check:** `creationRecovery.test.ts` verifies both `err.status = 400` and HTTP 405/413 flip
    `rejected = 1` so retries remain permitted.
- **An operator reject is the only other way to `rejected = 1`:** an uncertain outcome (timeout, network or server
  error, lost response) never flips the flag automatically. `POST /api/integrations/:id/creation-intents/reject`
  (`CreationIntentService.reject`, `AppDatabase.rejectCreationIntent`) sets it after a server marker search on the
  target provider, under the guards of §28. Both kinds of rejection behave the same afterwards: the next
  `createWithRecovery` reopens the intent with the same marker, resets its `created_at` and POSTs without a lookup.

## 8. Truncated scans must not advance the checkpoint past what was seen

- **Never checkpoint a capped or truncated scan past the last record actually seen:** when a listing
  stops early, either advance only to the last seen ordering key (`updated_at`, ascending) and only if
  that is real progress, or keep the checkpoint and fail. Checkpointing to "now" silently drops every record on the
  unread pages. A Freshworks scan of either product that stops at its page cap, the direction budget or an HTTP 429
  after progress advances to the point read up to (JFSHD-171, JFSHD-195), and the final budget check before
  completing is skipped for a partial cursor, because every page up to it is queued. A Jira scan still fails.
  - **Why:** a retained checkpoint alone makes the window grow forever; a "now" checkpoint loses data.
  - **Check:** `src/services/polling/pollingService.ts` Freshworks loop; `stopAt` sets the partial cursor only when
    `from` moved past `since`, and the sweep is skipped for that cycle.
- **Freshworks discovery walks `updated_at`, not page numbers (JFSHD-195):**
  - **Rule:** both products are listed by `order_by=updated_at&order_type=asc`, 100 per page. After a full page the
    next request asks `updated_since` = one second before the last *settled* ticket (updated more than `OVERLAP_MS`
    before the pass start), page 1; page numbers only when a page gives no progress. The cycle after a `PARTIAL` one
    starts exactly at the checkpoint, without the overlap, so any progress of a second or more counts. A refused
    `order_by` (HTTP 400 naming the field) or a page out of order reads the window again by page number, and that
    cycle cannot end as partial: Freshservice in its default order; Freshdesk always gets `order_by=updated_at`, so a
    refusal there fails the cycle. The first partial scan after a full one can set the checkpoint up to five minutes
    earlier than it was (it started from the overlap); do not refuse that, or a burst larger than one cycle never ends.
  - **Why:** by page number, a ticket updated during the scan moves to the end and shifts an unread one onto a page
    already read. A ticket updated during a request could be listed at its old place with its new time, so it is no
    proof of progress. 30 per page met the listing's own per-minute limit on a large backlog and restarted from the
    same checkpoint each time. The Freshservice reference documents only creation time as the order and does not name
    `order_by`; its API validates it against a list that contains `updated_at`. Checked live on 2026-12-23 on a
    Freshservice sandbox: order correct in all three workspaces, `updated_since` includes a ticket updated in that
    same second, and the order without `order_by` is creation time. Freshdesk was not checked live (suspended
    sandbox).
  - **Known remainder:** a group of tickets updated in the same second that is larger than one cycle can read makes no
    progress and fails every cycle (Bulk Migration); inside it pages are still read by number, so the old shift is
    possible there. A listing that accepted `order_by` but ignored it is noticed only when two settled tickets of one
    full page are out of order. A Freshdesk catch-up that was partial at the upgrade continues once without the overlap.
  - **Check:** `src/tests/polling.test.ts` and `src/tests/freshClient.test.ts` (tests named (JFSHD-195)).
- **A partial scan is recorded and shown, never as a plain completed cycle (JFSHD-171):** a cycle that stops at a
  Freshworks page cap, the direction budget or a rate limit completes with `scan = 'PARTIAL'`, which `completePollingCycle` writes to
  `polling_state.last_scan` in the same update as the cursor; a full cycle writes `'FULL'`, and `failPollingCycle`
  never touches it, so it always describes the last completed cycle. Health derives `coverage` from it
  (`pollingCoverageOf`: `CATCHING_UP` for `PARTIAL`, after `FAILED`, `OVERDUE` and `RATE_LIMITED`, before `CURRENT`),
  and the sweep status of a due group held by a partial or failed cycle is `DEFERRED`, with no timestamp written. One
  `SKIPPED` Activity log entry is written when a partial cycle follows one that was not partial (no log run is active, so `addLog` stores `run_id = log.id`: it counts as one run in
  `GET /api/stats/daily` and the Overview runs chart, but neither as a sync nor as a failed run). A scan without progress still throws and keeps the previous checkpoint with a
  `lastError`. Never show "last poll" alone as proof that a direction is current, and never write a sweep timestamp for
  a check that was not queued.
  - **Why:** after a long downtime a cycle reads only part of the changes per cycle; a fresh completion time next
    to an old checkpoint hid that, and a deferred sweep with a fresh time claimed a check that never ran.
  - **Known remainders:** a row completed before the upgrade shows "scan result not recorded yet" until its next
    completed cycle (`last_scan` is NULL). The budget partial path applies only when the budget has run out before a page
    request: a scan whose last, short page returns after the deadline still fails at the final budget check and keeps
    the checkpoint, and its retry usually stops between pages and completes as partial. A Jira scan that runs out of its 120 s budget still
    fails and keeps the checkpoint (oversized windows need Bulk Migration). The Settings card lists no row for a rule
    whose stored configuration cannot be parsed (it is a `rules` health problem and Inbox item instead). A sweep
    timestamp is the time the pairs were queued, not the time their checks completed.
  - **Check:** `src/tests/polling.test.ts` (partial and full scans, checkpoint, sweep timestamps, the log entry,
    a scan without progress), `src/tests/pollingCoverage.test.ts`
    (coverage precedence, sweep states, rows without a checkpoint row), `src/tests/observability.test.ts` (the
    checkpoint gauge and the health rows), `src/tests/dashboardPollingCoverage.test.ts` (the card texts and the
    catching-up marker).
- **A short Jira page ends a scan only when Jira does not say that more follow (JFSHD-148):** the Jira loop in
  `pollingService.ts` stops on `isLast`, and on a page shorter than `PAGE_SIZE` without a token only when the client
  reports no `isLast` at all. `JiraClient.searchIssues` always sets it: from the response on `/search/jql`, and on the
  offset fallback from `total` (`startAt + issues.length >= total`). A non-final page without a token continues by key
  (`key > <last key>`, offset zero); an empty non-final page throws, so the checkpoint is retained.
  - **Why:** a server may return fewer issues than `maxResults` asks for (a lower server-side page cap). The short
    first page then ended the scan and the checkpoint advanced past every issue on the unread pages: an unlinked one
    stayed undiscovered until its next update, a linked one waited for the linked-record sweep.
  - **Known remainder:** a server whose `total` stays above what its listing returns fails the direction on every
    cycle (`Jira polling returned an empty non-final page`) instead of skipping silently; a small server page cap
    also shrinks what one cycle reads inside the direction budget (oversized windows need Bulk Migration).
  - **Check:** `src/tests/polling.test.ts` (the two JFSHD-148 tests run the real client on the offset fallback with
    one issue per page: both issues queued and the checkpoint advanced; a total that is never reached keeps the
    checkpoint and the queued work; JFSHD-153: the Cloud cursor with a short page that carries a token and with an
    empty page that is not the last, a Freshworks listing and a queue write that fail on a later page).
    `src/tests/migrationEngine.test.ts` (a migration on the offset fallback with one issue per page).
    `linkReconciler.ts` (`jiraPass`) follows the same rule.
- **A Cloud page without `isLast` is the last only when it carries no token, empty or not (JFSHD-188):**
  `JiraClient.searchIssues` reads it as `isLast ?? !token`, and an explicit `isLast` wins. The response has one meaning
  for polling, historical migration, link reconcile and `findCreationMarker`: the first three fail or end incomplete on
  an empty non-final page, and the marker search reads on with the token.
  - **Why:** reading an empty page with a token as the last one advanced the polling checkpoint past unread pages, and
    made the marker search report no matches. Known: Jira Cloud sent `isLast` on every response we checked live on
    2026-12-23 (a first page, the last page, an empty result), so this is a fail-closed rule, not an observed loss.
  - **Check:** `searchIssues` in `src/services/jira/jiraClient.ts`; the JFSHD-188 tests in `jiraClient.test.ts`,
    `polling.test.ts`, `migrationEngine.test.ts` and `reconcileLinksEngine.test.ts`.
- **A page and a checkpoint belong to the connection they were read from (JFSHD-147):** `isActive` in
  `pollingService.ts`, checked after every provider await and after each page of a linked sweep, also requires that the
  rule still reads the direction's source side from the connection the cycle polls; the enqueue and
  `completePollingCycle` follow it with no `await` between. It is also checked before a direction's
  `getOrCreatePollingState`, and the scan re-reads each rule before it uses it (the list is read once per pass): a stale copy would create again the row a save just deleted, seeded at the
  pass start, and a later first assignment keeps that row (a deleted rule's row even fails on its foreign key). A late failure of the old connection records nothing (no `lastError`, log entry, streak or alert). A save
  that moves the rule away from a stored connection (`dropWorkOfMovedConnections` in `saveIntegration`) deletes the
  rule's `PENDING`/`FAILED` `POLL_SYNC` and `MANUAL_SYNC` jobs of that side and that side's `polling_state` row, so the
  next scan seeds it at now; a first assignment changes neither. A switch between two connections of the same site
  is a move too: rotate credentials by editing the connection in place.
  - **Why:** jobs carry only the rule and the record key or id, and the worker resolves the rule's current
    connection, so an `ABC-1` read from the old site would sync the unrelated `ABC-1` of the new one, and the old
    site's checkpoint would skip or replay the wrong window. In a `BIDIRECTIONAL` rule the second direction runs on
    the clients read before the first direction's awaits.
  - **Known remainder:** moving a *connection* itself to another site with `PUT /api/connections/:id` (allowed
    without confirmation when it has no links or intents) changes no rule, so a poll in flight, queued discovery jobs
    and the checkpoint of the old site still apply to records with the same keys on the new site. Disable the rules
    that use the connection and let their queued jobs drain (a disabled rule's jobs complete without syncing; delete
    their failed jobs) before moving it.
  - **Check:** `src/tests/pollingConnectionChange.test.ts` (both directions, the second direction of a bidirectional
    pass and its checkpoint, a rule disabled, cleared or deleted during another rule's request, a move between pages, a late failure, the save's deletions, a first assignment, the route).
    `src/tests/concurrentOperations.test.ts` (through the route with a real worker: a move refused while a job of the
    rule runs deletes nothing; a waiting job of the side that did not move runs through the new connection, and its
    pair belongs to it).
- **A linked sweep reads, decides and queues one page in one step (JFSHD-227):** `syncLinkPages` reads 500 links, the sweep
  queues the due ones in one transaction, and only then the event loop gets a turn and `isActive` is asked again. Never
  carry links or ids over a turn and never read the pages ahead. `SyncEngine.enqueueResync` does the same without
  `isActive`: a deleted rule has no links left to read. The pages end with the newest link of the start. A link whose
  metadata cannot be parsed is queued like an active one, so the sweep goes on and only the job of that pair fails, with an
  alert, until the row is repaired. An error would end the cycle after its first pages, and each retry would sweep them again.
  - **Why:** an unlink deletes the waiting jobs of the pair (§17). A `POLL_SYNC` job queued after it from an older read is the
    discovery of an unlinked record, and its run creates a second counterpart. A resync writes every field, so a pair linked
    after the request must not get its job: a manual link promises to copy nothing (§17).
  - **Rule:** the time budget of a direction is for its provider requests. It is checked before the sweep: a sweep that
    failed its cycle by its own length would be repeated by every cycle.
  - **Known remainders:** SQLite gives the row number of the newest link again after that link was unlinked. A pair linked
    right after it, while a resync still queues its pages, takes the number and gets a job. Everything else that reads a link
    still fails on damaged metadata: discovery looks up the link of each listed ticket, so after an update of such a ticket
    every rule that polls its Freshworks connection fails that direction until the row is repaired, and *Synced issues* and a
    save that changes a mapping of the rule answer 500.
  - **Check:** `src/tests/linkPages.test.ts` (a turn after each page, a pair linked or unlinked and a rule disabled, turned,
    deleted or held or the server stopped between two pages, the same for the resync), `src/tests/pollingRobustness.test.ts`
    (the budget).
- **`isActive` covers only what a queued job cannot check again (JFSHD-153):** the connection, the direction and the
  enabled flag. A change of the rule's scope during a request (Jira project or issue type, Freshworks routing) is not
  checked there: the page is filtered and queued with the rule as the cycle read it, and the handler applies the rule
  as stored when the job runs (both handlers match an unlinked record against the current rule), so the job completes
  without creating anything. Never let a handler trust that a queued record is in the rule's scope.
  - **Check:** `src/tests/concurrentOperations.test.ts` (the project and the routing changed during the request; the
    direction changed or the rule disabled during it: nothing queued, the checkpoint kept, the window read again
    once the rule polls that direction).

- **A historical migration lists everything before it syncs anything (JFSHD-164):**
  - **Rule:** `runBackgroundMigration` first puts the key of every matching record into `migration_items`
    (`migrationListing.ts`), and only after `listed_at` is set syncs them one by one, each read fresh by the handler
    (`issue: { key }`, `ticket: { id }`). The item list is the only checkpoint: a resume takes the `PENDING` rows and
    never a stored page token or page number. A listing that does not reach its end fails the task, and a resume
    empties the list and lists again (a record listed before may not match the query any more). A Freshdesk listing
    without a query or with only `company_id:N` walks `updated_since`
    like polling (JFSHD-195), which also lifts the 30,000 ticket limit of page numbers. Within one update second, and
    in the last five minutes, it needs page numbers. An update or a deletion moves the other tickets up, so such a group
    is read to its end and then **back to page 1**: what slips up is on a page still to be read. What was updated
    meanwhile is the next window, from 30 seconds before the newest time read, because an updated ticket can stay at its
    old place for a moment. The listing ends when one page holds the whole window, or when a window is no shorter than
    the one before and brings no ticket new to the listing (one created since the start does not count).
  - **Why:** a sync updates its records and moved them between the pages that were still to be read, a page token or
    number is worth nothing after a pause or a restart, and the objects of a search page could be minutes old. Keyset
    listing is safe only because nothing is synced during it. Reading a group forwards until a pass
    brings nothing new proves nothing: a ticket can slip up in every pass. Repeating a pass for every update, or moving
    on with every ticket that settles, never ended on a busy account.
  - **Rule (what fails every record stops the run):** with the list read ahead, no listing page fails any more when a
    token expires or a provider goes down. `syncItems` therefore stops the task as `FAILED` at a 401, and at the third
    record in a row that ends in `AUTH`, `UPSTREAM_OUTAGE` or `NETWORK_ERROR` (Freshservice answers a rejected key with
    403, which can also mean one record), and pauses it (`RULE_CHANGED`) when the rule was disabled or changed
    direction. Any attempt of the record counts, not only the last: after a create without an answer, the next attempt
    ends in `Creation lookup failed` or `Creation outcome unknown`, which names no provider error. The record at hand
    keeps no outcome. The ones that failed before it in that row stay `FAILED`: a resume that began with them again
    could stop at the same records forever.
  - **Known remainders:** the query is not evaluated again after the listing, so a resume can sync a record that stopped
    matching it (the dashboard asks first). More than 30,000
    Freshdesk tickets updated within one second (or within the last five minutes) fail the
    listing. A connection moved in place to another site during a run is not noticed by that run (a resume checks the
    site). Listings by page number (Freshservice, Jira Data Center) can still miss a record that leaves the result
    while it is listed. A resume within seconds of a crash can fail the record whose Jira issue was just created
    (`Creation outcome unknown`, the search index lags, §7); retry-failed finds it. The Freshdesk listing was not
    checked live (suspended sandbox). It relies on Freshdesk keeping the order of tickets with the same update time from
    one page to the next, and on a host clock less than five minutes ahead (else it can fail with `did not list the
    tickets by update time` or skip tickets). It can still miss a ticket that is updated while it runs, when Freshdesk
    answers from replicas with different lag or when the same tickets are updated many times a second; polling of the
    enabled rule finds such a ticket by that update.
  - **Checked live on 2026-12-25 (Jira Cloud, Freshservice):** a page token of another JQL and an invalid one answer
    HTTP 400 `The provided next page token is invalid or expired`; both Freshservice listings (plain and filter) come
    newest first by creation time, so a later page number names other tickets once new ones exist. A process killed
    right after a remote create, in either direction, left one record per source record after the resume.
  - **Check:** `src/tests/migrationListing.test.ts`, `src/tests/migrationResume.test.ts`,
    `src/tests/apiMigrationItems.test.ts`, `src/tests/migrationEngine.test.ts`.

## 9. Freshworks → Jira field values are shaped by the Jira field schema

- **Rule:** `mapCustomFieldsFreshToJira` (`src/services/sync/fieldMappers.ts`) returns the Freshworks values after
  `valueMapping`; before they are written, `shapeJiraFields` (`src/services/sync/jiraFieldShaping.ts`, JFSHD-106) turns
  each one into the shape of the Jira field's `schema`. An update reads the issue's editmeta (`JiraClient.getEditMeta`);
  a create reads the create screen of the rule's project and issue type (`JiraClient.getCreateFieldMeta`, cached for 5
  minutes) before the same-site check, because no await may come between that check and the creation intent (§18). The
  handler (`freshToJira.ts`) and the rule preview call the same `shapeFreshToJiraFields` (`ruleMapping.ts`, §10). The
  shapes, also for the rule's `jiraCustomFieldForTicketId`:
  - single select and cascading select (`option`, `option-with-child`): `{ id }` of the allowed value that matches by
    id, value or name, case-insensitively (also `Label (ID: x)` from a value mapping); `{ value }` when the screen lists
    no allowed values. A disabled option (`disabled: true`, still listed by editmeta and createmeta, rejected by Jira
    with HTTP 400) is never written: an enabled option of the same name wins, else the field is skipped. Multi select
    (`array` of `option`) is a list of these. Versions and components: `{ id }`, or
    `{ name }` without allowed values;
  - user picker (`user`, `array` of `user`): `{ accountId }` from `resolveFreshValueToJiraAccount` (`userMapping.ts`):
    a Freshworks agent id or e-mail found in `userSync.userMappings` (`freshUserId`, `freshEmail` or `jiraEmail`), or a
    value that already is a Jira account id. `fallbackJiraAccountId` is never used here, so an unmatched value never
    overwrites a real user. An explicit assignee mapping resolves an agent id or e-mail the same way, otherwise it reads
    an account id or `Name (ID: accountId)` as before;
  - number: a JSON number; date: `YYYY-MM-DD`; date-time: `YYYY-MM-DDTHH:mm:ss.SSS+0000` in UTC (a date alone is
    midnight UTC). The day of an instant and the start of a day follow the connection's `dateTimezone` (below);
  - labels (system `labels` or a `:labels` custom field): a list, a label with a space is not written; another list of
    text (`array` of `string`, e.g. an app field): a list of strings; paragraph (`:textarea`) and the system `environment` field: ADF
    (`descriptionToAdf`); other text fields: a string (a list of plain values joined with `, `);
  - an empty value clears the field (`[]` for a list, `null` otherwise); list duplicates are dropped; a schema type
    the module does not know, and a field without a schema in the metadata, keep the value as mapped.
- **Invalid values skip only their field:** a value that is not allowed, not a number or date, an unmatched user, a
  label with whitespace, or a list or object where one value is expected leaves that field out (a list skips when one of
  its items does); the other fields are still written, and a `SKIPPED` entry `Jira field value not written: <field> (<reason>)`
  names it, written after the update and its baseline (on a create, after the record exists), so a retried job does
  not repeat it; Jira → Freshworks names its skipped fields the same way. The job does not fail and nothing is kept pending: the Freshworks baseline advances, so the value reaches
  Jira only after the next Freshworks change of the field or a forced sync (Resync, or a push on the Synced issues page).
- **Metadata that cannot be read:** when editmeta answers `{}` or the create screen cannot be read (permissions, an
  unknown issue type, older Jira), the values are sent as mapped and a `SKIPPED` entry `Jira edit|create screen metadata
  could not be read; sent … without shaping them by field type` is written; Jira may then reject them. A 429 on either
  read is thrown, so the job is parked like any rate limit (§20) instead of writing unshaped values.
- **Jira → Freshworks:** a Jira user in a mapped field becomes its Freshworks agent id
  (`resolveJiraUserToFreshAgentStrict`: `userMappings`, then the agent with the user's e-mail when `autoMapByEmail` is
  on; never `fallbackFreshUserId`). A field whose user has no agent is left out with a `SKIPPED` entry `Freshworks field
  value not written: …`, logged once per Jira change of the field (or forced sync), not on every poll. A Jira ADF value
  written into a Freshworks custom field becomes plain text (`adfToText`); `description` keeps HTML. An empty Jira
  value clears a Freshworks `custom_text` or `custom_paragraph` field with `''`, because Freshdesk rejects `null` for
  them with HTTP 400 (checked on a sandbox; it reads both back as `null`). The field types come from
  `FreshClient.getTicketFieldTypes` (the ticket field catalogue, cached 60 seconds) and are read only when a mapped
  value is `null`; when they cannot be read the value stays `null`. Freshservice accepts both `''` and `null` for text,
  paragraph and dropdown fields and reads them back as `null` (checked live 2026-12-16).
- **Freshservice does not validate the type of a dropdown value:** a list written to a `custom_dropdown` answers 200 and
  is stored as the text `["Full outage"]` (seen live 2026-12-16). Never map a Jira multi select to a Freshservice
  dropdown Jira → Freshworks: no job fails, the ticket just holds a value outside its choices. Auto-map proposes that
  pair Freshworks → Jira only.
- **A Freshworks date with a time is an instant; its day depends on a time zone (JFSHD-206).** A Freshservice date field
  can hold a time (`date_only: false`). A day picked in its UI is stored as midnight in the agent's time zone and returned
  in UTC (seen: `2026-12-17T05:00:00Z` for 17 December in Eastern Time), so cutting off the time gives the day before
  east of UTC, and a Jira date written as it is becomes midnight UTC, the evening before west of UTC. No error shows
  either. The Freshworks connection therefore has `dateTimezone`: `shapeDate` reads the day of an instant there, and
  `startFreshDatesAtLocalMidnight` (`ruleMapping.ts`) writes a Jira day as its start there, only into fields
  `FreshClient.getTimedDateFields` names. Without it both stay in UTC, as before. Snapshots keep the raw provider values,
  so setting a zone causes no write by itself, and the stored instant is no change on the next poll (§1). Use
  `localTime` and `startOfLocalDay` of `scheduleHelper.ts`; never slice a date with a time or add offsets by hand.
  - **Catalogue read:** it happens only for a Jira day on a connection with a zone, and a failed read fails the job
    before any write, because the value would be stored as another day. A field missing from the catalogue (a key
    that may not read it, HTTP 403, or a field the catalogue does not list) is written as midnight UTC, without a log entry.
  - **Dates synced before the zone was set** stay until they change, but a forced sync or an edit of the date mapping reads
    them in the new zone. A day picked in Freshservice east of UTC is wrong in Jira (correct it Freshworks → Jira). A day
    the Hub wrote from Jira is stored as midnight UTC, which west of UTC is the day before: there Jira is right, and a
    Freshworks → Jira run moves it back a day (correct it Jira → Freshworks). The engine cannot tell the two apart: midnight
    UTC is also 17:00 in California in summer, so it must not be read as "a date alone".
  - **Known remainders:** one zone per connection, so agents in several zones can see a neighbouring day. A Jira date
    holds no time: a forced Jira → Freshworks resync, or a Jira edit of the date, replaces a time picked in Freshservice
    with the start of the day. A time without an offset keeps its written day.
    Not checked live: what a Freshservice field with `date_only: true` returns. A plain date keeps its day; midnight UTC
    would be read as the day before west of UTC.
  - **Check:** `src/tests/typedJiraFieldSync.test.ts` (both directions, echo, a zone set later, a failed catalogue read),
    `src/tests/jiraFieldShaping.test.ts`, `src/tests/scheduleAndSettings.test.ts` (daylight saving time). Checked live on
    Freshservice on 2026-12-16 in Europe/Copenhagen (winter and summer) and America/New_York.
- **Freshservice typed fields (checked live 2026-12-16, JFSHD-193):** the field catalogue names them `custom_date`,
  `custom_number`, `custom_multi_select_dropdown` and `nested_field` (a dependent field; its lower levels are listed in
  `nested_fields` and are separate keys of `custom_fields`). `null` clears each of them; `''` is refused (HTTP 400) for
  a date and a number. `custom_number` takes whole numbers only. Changing an upper level of a dependent field resets the
  levels below it, and a lower value that does not belong to the upper one is refused with HTTP 400.
- **Labels ⟷ tags (JFSHD-110):** a Freshworks tags → Jira labels mapping is filtered by `labelTagFilter` before its
  value mapping and merged with the issue's current labels before `shapeFreshToJiraFields`, so labels that never came
  from Freshworks stay (§36).
- **Proposals and warnings:** helpers that propose mappings (the wizard's auto-map in
  `src/services/setup/autoMapping.ts`, templates, importers) propose only pairs the engine writes in the proposed
  direction. Auto-map proposes text, number, single select, multi select, paragraph and date pairs in the rule direction, a Jira multi
  select with a Freshworks dropdown Freshworks → Jira only (Jira → Freshworks would write a list into one dropdown), and
  skips date-time, user and cascading fields. The rule editor warns about types written only in part (§32).
- **Why:** Jira Cloud REST v3 rejects raw strings for selects, user pickers, paragraphs (ADF), labels with spaces,
  numbers sent as text and dates in other formats with HTTP 400, which failed every Freshworks → Jira create or update
  of the pair, not just the field. HTML in a Freshworks custom text field shows its tags.
- **Known remainders:** a cascading select gets only its parent option (one Freshworks field holds no child).
  A Jira paragraph paired both ways with a Freshworks paragraph is lossy (§3): Jira → Freshworks writes `adfToText`
  (marks dropped, links as `text (url)`, images as `[Image: X]`), and the next Freshworks → Jira write of that field
  (an edit of the Freshworks field, a forced sync or a push from Freshworks) puts the flat text back into Jira,
  replacing its images and formatting with text.
  Date-times are written to the millisecond in UTC (a value without an offset is read as UTC). A Freshworks e-mail
  that is not in the user mappings is not looked up in Jira (no user search API). Fields not on the issue's edit screen
  are still dropped by `validateFieldsAgainstEditMeta` (§15.2 of Sync Engine), although Jira Cloud may accept some of
  them. Of the Freshworks field types auto-map uses, `custom_date` and `custom_multi_select` were checked against the
  Freshdesk admin ticket field API only (a multi select needs a plan that has it). Freshservice names a multi
  select `custom_multi_select_dropdown`; auto-map treats both names as a multi select (JFSHD-205).
  A Jira number with a fraction mapped to a Freshservice `custom_number` fails the whole ticket update with HTTP 400
  until the Jira value is a whole number. A Jira change of only the upper levels of a dependent field leaves the lowest
  Jira value in place although Freshservice has reset it, because unchanged fields are not sent.
- **Check:** `src/tests/jiraFieldShaping.test.ts` (each schema type, skips, empty values, user resolution),
  `src/tests/typedJiraFieldSync.test.ts` (create and update shaping in the handler, skipped fields logged and the
  others written, unreadable metadata, 429, Jira users and ADF into Freshworks), `src/tests/autoMapping.test.ts`
  (the type table and directions), `src/tests/dashboardWizardDraft.test.ts` (the field-type warnings) and
  `src/tests/rulePreview.test.ts` (the same shaping and `Not written:` reasons in the preview).

## 10. Rule preview must not re-implement mapping

- **Rule:** `previewRule` (`src/services/sync/rulePreview.ts`) must call the same `ruleMapping.ts` functions as the
  handlers. Never copy mapping logic into the preview, or it drifts and shows values the sync would not send. It must
  stay read-only: no DB writes, locks, logs or remote writes.
- **Known mirror:** the UPDATE preview's choice of which fields a full sync writes (the no-baseline branch of
  `jiraToFresh.ts` and the field payload of `freshToJira.ts`) is mirrored in `rulePreview.ts`, not shared. When
  either handler's update-field conditions change, update the preview in the same change (e.g. the images-off
  description skip of `freshToJira.ts`, `jiraHoldsTransferredImages`, JFSHD-105). The labels ⟷ tags row
  merges without a base, as a forced sync does (§36): it adds the managed items and removes nothing.
  - **Why:** an operator trusts the preview before enabling a rule.
  - **Check:** `src/tests/rulePreview.test.ts` uses throwing write fakes and unchanged row counts, and the handler
    suites still pass; `src/tests/apiRulePreview.test.ts` does the same for both routes (a new draft, an edited saved
    rule, the contents of every written table, so an upsert such as `initializeMappingSignatures` is caught, throwing
    clients) and `src/tests/dashboardWizardDraft.test.ts` checks
    that Preview draft posts `wizardPayload()` and leaves the editor clean.
- **Rule:** the draft preview (`POST /api/integrations/preview-draft`, the rule editor's **Preview draft**, JFSHD-120) is
  the same `previewRule` on the rule normalised by `buildIntegrationRule` (`src/routes/api/ruleBody.ts`, the normaliser of
  `POST /api/integrations`), with clients from `SyncEngine.clientsForConnections` (the body of `getClients` after its
  rule lookup, so cache, pacing and rate-limit registration are the same). Never normalise a draft or build its
  clients another way, and never call the save's write steps (`initializeMappingSignatures`, `saveIntegration`) from
  it. Both preview routes share `sendRulePreview` (direction and project checks, 404, 409, sanitized 500).
- **Rule:** the draft's `id` decides whose records it sees. With the id of a saved rule (an edited rule) the draft is
  that rule: its links (UPDATE), ignored records and creation intents are its own and `integrationId` is that id.
  Without one (a new rule or a Duplicate copy) `buildIntegrationRule` gives a random id, so every existing link is
  another rule's (SKIP "linked under another integration") and `integrationId` is null. The dashboard sends exactly
  `wizardPayload()`, the body Save would send, and never changes the form.
- **Rule (JFSHD-110):** titles, labels ⟷ tags and comment headers in the preview call the sync's own code: the create
  builders render `titleTemplates`, `jiraToFreshUpdateSubject` / `freshToJiraUpdateSummary` strip this pair's affix,
  `mergeLabelTags` / `sameLabelTagSet` give the tags or labels row, and `newestCommentHeader` (`commentSync.ts`) picks
  the comment with `copiesJiraComment` / `copiesFreshConversation`, the predicates of the comment passes, and renders it
  with `renderCommentHeader` (§36).
- **Rule (JFSHD-204):** the Freshworks `type` row calls the sync's own decisions, which live outside the handler's field
  conditions: `freshCreateTicketType` (`freshClient.ts`, used by `createTicket`) gives the type a create sends (none on
  Freshservice), and `freshUpdateWritesType` (`ruleMapping.ts`, used by `jiraToFresh.ts`) refuses a differing type on
  a Freshservice update, which the preview lists in `errors`, and leaves out an equal one (`changes: false`). A check
  that the handler or the client makes on a mapped value belongs in such a shared function, not inline.
  - **Check:** the ticket type test of `src/tests/rulePreview.test.ts` covers both platforms, linked and new.
- **Rule (unset routing fields):** a stored rule reads as `null` for a department or group it does not set, a draft as
  `undefined`, and the preview lists every value but `undefined`. A create row taken from the rule itself therefore
  turns `null` into `undefined`, as `createTicket` leaves such a field out.
  - **Why:** the preview of a create listed `department_id` and `group_id` as changes without a value for every saved
    rule without them, on both products.
  - **Check:** the test of the fields a rule does not set in `src/tests/rulePreview.test.ts`.
- **Rule (JFSHD-157):** the bulk preview (`src/services/sync/bulkPreview.ts`) adds no mapping of its own: every row is a
  `previewRule` result. The conflict decision compares the target snapshots the LAST_WINS blocks of the handlers build
  (`freshTargetSnapshot`, `jiraTargetSnapshot` in `linkSnapshots.ts`), so change them there. The dashboard only counts
  and prints what the rows say (`src/web/bulkPreviewSummary.ts`), and never claims more records than it previewed: an
  `ERROR` row was not previewed, and "all" needs a listing that reached its end (`complete`), not a short page (§8).
  - **Why:** an operator decides from the sums whether to enable or migrate a rule.
  - **Check:** `src/tests/bulkPreview.test.ts`, `src/tests/bulkPreviewSummary.test.ts`.
- **Rule (writes outside the mapped fields):** what a handler adds to an update without a mapping (the issue key, the
  ticket id, resolve fields) is a field row of the preview too; a row of the source record has `onSource`.
  - **Why:** a pair that only got such a field was shown as "no change", also for every pair of a rule whose link field
    was just configured.
  - **Check:** the test of link and resolve fields in `src/tests/bulkPreview.test.ts`.
- **Rule (what counts as a change):** the ticket's value is compared with what the client sends (`freshFieldMatches`: ids
  and codes through `normalizeFreshPayload`, then without regard to number or text, list order and the form of an empty
  value). A status an earlier run holds (`unsyncedStatus`, an unfinished path, §30 and §50) is no change either; the
  handlers and the preview ask `statusHold.ts`, so a new kind of hold goes there.
  - **Why:** `"2"` against `2` or an empty text against `null` made every synced pair a "would update", and a held status
    promised a move that no sync makes.
  - **Check:** the test of types and empty forms in `src/tests/bulkPreview.test.ts`, the held status test in
    `src/tests/bulkPreviewRequests.test.ts`.
- **Rule (request estimate):** `estimateSyncRequests` is a model of the handlers' provider requests, not a count of
  them. A change to the provider requests of a handler must change it in the same change.
  - **Why:** the estimate is what the operator compares with the providers' rate limits.
  - **Check:** `src/tests/bulkPreviewRequests.test.ts` runs the real handlers against a counting provider.
- **Known remainders (bulk preview):** every row is a full sync, not what the next poll writes. The linked sample is the
  most recently synced pairs, and two samples can differ in their counts. The estimate leaves out comments, attachments,
  images, sub-tasks and retries. Another rule may take a new record first (§42). Without rows, a value that the last
  branch of the built-in table stands for is not a missing mapping: Freshworks priority 2, a Jira priority named Medium
  or Normal, a Jira status of the "To Do" category or without a category. An assignee whose own agent is also the
  fallback agent, found by e-mail, is listed as unmatched. A create row does not list the link fields written after it, nor
  the status and priority 2 that the client sends when no mapping gives one. The initial Jira status of an unfinished
  creation (`pendingPostCreate`) is written with the creation's fallback, which the preview of the pair does not show.
  A date in a resolve field is shown without the start of day in the connection's time zone that the handler adds.
- **Rule (JFSHD-168):** the routing check (`src/services/sync/routingCheck.ts`) calls the handlers' decisions:
  `jiraRoutingMismatch`, `freshRoutingMismatch`, `resolveActiveTriggerFilters` / `matchesTriggerFilters`,
  `matchesIssueJql`, `sameSiteSkipReason`, `isRecordIgnored` and `guardPendingCreationTarget`. A new reason for which a
  handler skips a record is added to the check in the same change, as a function both call where it is a decision.
  - **Why:** a check that says "matches" for a record the sync skips sends the operator looking in the wrong place.
  - **Check:** the parity test in `src/tests/routingCheck.test.ts`.
- **Known remainder:** for a Freshworks ticket the preview shows only the target Jira status. It does not show which
  transition would be used, the `jiraTransitionFields` it would send, a `jiraTransitionPaths` walk, or whether the
  workflow can reach the status at all (that needs the issue's transitions, §30). A status without a row is not shown
  as a status row: the preview gives `Not written: status (Jira status "<name>" has no Jira → Freshworks row in the
  status matrix; the Freshworks status stays as it is)`, or for a ticket `(Freshworks status <code> has no Freshworks →
  Jira row …; the Jira status stays as it is)`, from the same `ruleMapping.ts` decision the handlers use (JFSHD-214).
- **Known remainders (draft):** only the draft's own Freshworks routing (ticket type,
  department, group, company, product, workspace, `matchesFreshNewItem`) is checked: another enabled rule that matches the same new ticket and may
  take it first is not part of the preview; the routing check (`POST /api/integrations/routing-check`) shows those rules.
  The save's checks that are not about mapping (the connection-move 409s and whether a
  Freshservice connection can create the ticket type) are not run.
  An edited draft sees the rule's records as they are stored now, not as its save would leave them: when the draft
  changes a connection, the save deletes that provider's ignored records and assigns the new connection ids to links and
  creation intents that still carry the legacy `''` id, but the preview still applies those ignored records (SKIP where
  the saved rule would create) and does not find those legacy links (CREATE where it would update). Deliberately not
  mirrored, so the save's link-identity logic has one home; save first, then preview. A rule with links cannot
  move an assigned connection anyway (409), so the legacy case only arises when a rule gets its first connections.

- **Rule (requests of the routing check):** the record is read once per connection, and the JQL of all rules on a
  connection goes to `matchIssueJqls` in batches of `JQL_MATCH_MAX` (10; Jira Cloud answers 50 with HTTP 400 `Too many
  JQL queries`). A site paused or held for its rate limit is not asked, and a 429 goes through `applyRateLimit` (§20).
  Never call `matchesIssueJql` per rule: it reads the issue again each time and spends the limit the sync needs.
  - **Check:** `src/tests/routingCheck.test.ts` (30 JQL rules: one read, three requests; a pause and each kind of 429).
- **Rule (recovered creations in the routing check):** `awaitsCreationRecoveryReview` is the read-only half of
  `needsCreationRecoveryReview`; the check uses it to leave out the filters where `completesRecoveredCreation` does.
  - **Check:** `src/tests/recoveryFollowupFilters.test.ts` (the check, then the real follow-up run).
- **Known remainder (invalid JQL):** Jira Cloud answers `POST /rest/api/3/jql/match` for an unknown field, a syntax error
  or an unknown project with HTTP 200, no match and an empty `errors` list (seen on 2026-12-23). `matchesIssueJql`
  therefore reads a JQL that is not valid as "does not match", and a rule with one skips every issue. The routing check
  names both causes in its text; only the JQL test of the rule editor (`POST /api/jira/jql/test`) tells them apart.
- **Known remainders (routing check):** readiness of a draft (schedule, rate limit, connections) uses the draft's
  values, while stored links, intents and ignored records are read as they are now, as in the preview. A creation of
  the opposite direction that was never linked shows as a rule's `hold` text, not in `holders`.

## 11. Trigger filters are a tree, not a list

- **Rule:** a trigger filter scope (`all` / `newItems` / `synced`, or the legacy array) holds conditions *and*
  `{ match: 'ALL' | 'ANY', conditions }` groups. Read it only through `src/services/sync/triggerFilters.ts`:
  `matchesTriggerFilters` to evaluate, `extractFilterConditions` to list the fields involved (it flattens groups),
  `describeTriggerFilters` to show it, `explainTriggerFilters` to show each condition's and group's result for one
  record (it redacts credential fields). Never iterate a scope array and treat each entry as a condition. The condition of a
  field mapping (`condition.jiraFilters`, `condition.freshFilters`) is the same tree without scopes (§57).
- **Rule:** the nesting depth the API accepts (`src/routes/api/bodySchemas.ts`, two group levels) must equal what the
  dashboard wizard can edit; otherwise a rule saved through the API or an import cannot be edited in the UI.
- **Why:** code written for flat lists (field lists for Jira searches, live-test fixtures, preview text) silently
  ignores conditions inside groups — a field is not fetched and the filter never matches, or a summary hides an
  `OR`. Flat filters stored before groups existed must still evaluate exactly as before.
- **Check:** `src/tests/triggerFilterGroups.test.ts` (flat-filter parity, groups, flattening, description) and
  `src/tests/api.test.ts` (deeper nesting and empty groups rejected).

## 12. The linked-record sweep is also the retry path

- **Rule:** the sweep (`src/services/polling/pollingService.ts`) queues links in two groups with their own interval
  (`linkedSweep`): active pairs and closed pairs. A pair is closed only when `isClosedLink`
  (`src/services/sync/linkSnapshots.ts`) says so: Freshworks snapshot status 4, 5 or a code in the rule's
  `freshClosedStatuses` **and** Jira snapshot `statusCategory === 'done'`. The decision uses the link alone, never a
  remote call or a status label, and anything unknown is active. Every caller that tells closed from active passes
  the rule's `freshClosedStatuses` (`pollingService.ts`, `linkRow`, the pair lookup of `linkRoutes.ts`); the attention filter
  of `GET /api/links` and the Inbox read only the other states. A caller without the list classifies a pair in a
  custom closed status as active, which is the safe side.
- **Rule:** new link state that is finished "on the next run" must keep the pair active. Today that is
  `pendingCreationRecovery`, `creationRecoveryNeedsReview`, `pendingPostCreate`, `pendingJiraTransition` (§30),
  `pendingJiraDescription`, `pendingMarkerCleanup`, a non-empty `pendingJiraFields`, and any row in
  `side_effect_intents` for the link. The
  metadata flags are listed once, in `pendingWork` (`src/services/sync/linkSnapshots.ts`), which `isClosedLink` and
  the dashboard state use. When a new pending flag is added to `SyncLinkMetadata`, add it to `pendingWork` in the
  same change, its dashboard text to `linkPendingText` (`src/web/parts/links.ts`), and an example to
  `src/tests/linkPages.test.ts`. Its key begins with `pending` and a capital letter: **Needs attention** finds the links
  with unfinished work by that (`PENDING_LINK_SQL`), so a flag with another name would be missing there.
- **Why:** the closed group runs once a day by default and can be switched off. Unfinished work on a closed pair
  (a rejected Jira field, an image repair, a reserved comment) would otherwise wait that long or forever, because
  nothing else re-runs a pair whose update date does not move.
- **Rule:** `statusCategory` is recorded only from an issue that was actually read (`jiraStatusCategory`); a status
  written without a matching readback clears it. Never derive it from the status name or a mapping: names differ per
  workflow and language. It is not part of any checksum or of `fieldsChangedSince`, so it cannot cause an echo.
- **Rule:** "due" has one implementation, `dueLinkedSweeps` (`src/services/polling/sweepSchedule.ts`), used by the
  poller and by the health report; never re-implement the interval test. A due group held back by a partial or failed
  cycle is reported `DEFERRED` and never gets a timestamp (§8); a sweep timestamp is the time the poller queued the
  pairs, not when their checks completed.
- **Known remainder:** a `FAILED` job of a closed pair is retried automatically only by the next closed-group sweep.
  For a `FRESH_TO_JIRA`-only rule the Jira category is known only after a handler read the issue (for example the
  readback after a status transition); without that the pair stays active, which is the safe side.
- **Known remainder (JFSHD-214):** a pair whose statuses diverge on purpose (a ticket Closed without a Freshworks →
  Jira row while the Jira issue is still In Progress) is not closed, because `isClosedLink` needs Jira done, so it stays
  in the active sweep group (§50). Those sweeps compare checksums and write nothing; the cost is one read per active sweep.
- **Known remainder:** pending work recorded only in the link metadata (the `pendingWork` kinds other than
  `NEEDS_REVIEW`: `CREATION_RECOVERY`, `POST_CREATE`, `JIRA_TRANSITION`, `JIRA_DESCRIPTION`, `MARKER_CLEANUP`,
  `JIRA_FIELDS`) has
  no timestamp, so stuck cannot be told from in flight, and the Inbox (§22) does not list it; such pairs stay in the
  Synced issues "Needs attention" filter. A new flag that can get stuck needs a timestamp before the Inbox can list it.
- **Check:** `src/tests/linkedSweep.test.ts` (classification, every pending flag, reserved side effect, category
  recorded by both handlers and backfilled on an unchanged checksum, group intervals and timestamps),
  `src/tests/jiraTransitionFields.test.ts` (custom closed codes count only when configured and only with Jira done).

## 13. Manual pushes from the dashboard are gated by link state

- **Rule:** a `MANUAL` trigger bypasses operating hours (`assertWithinSchedule`) and the conflict policy
  (`JIRA_WINS` / `FRESH_WINS` suppression and the `LAST_WINS` freshness check), but keeps the rule direction, the
  trigger filters, the checksum early return ("Already in sync") and the "awaiting ... recovery" throws
  (`awaiting Freshworks creation recovery` and `awaiting Jira description image recovery` in `jiraToFresh.ts`,
  `awaiting Jira creation recovery` in `freshToJira.ts`). The one exception to the filters, for manual and
  automatic runs alike, is the run of the owning direction that completes a recovered creation (§5); this
  includes "Resume from Freshworks" on a pair in review.
- **Why:** the dashboard must not offer a push that would throw or bypass a protection. A thrown push is retried: it
  costs three attempts and a `FAILED` log entry per attempt, and raises a failure alert (repeats for the same
  record are deduplicated for two minutes). Meeting another run of the same record is not such a throw: the push
  waits for it without an attempt, log entry or alert (`RecordBusyError`, §35). A push against the master side of `JIRA_WINS` / `FRESH_WINS` applies
  every difference accumulated since the last baseline. Resuming from Jira is not offered because it overwrites the
  ticket with the new Jira issue's values (known remainder below). `linkPushOptions` (`src/web/parts/links.ts`) therefore:
  offers nothing without an enabled rule with both connections, or when the rule is not found; follows the rule
  direction; offers only "Resume from Freshworks" (`resumeCreationRecovery: true`) in `NEEDS_REVIEW`, and nothing
  when the rule direction does not allow a push from Freshworks (the policy hiding below does not apply to a
  resume); hides the push from Freshworks under `JIRA_WINS` and the push from Jira under `FRESH_WINS` on a
  bidirectional rule; hides the push from Jira when the key prefix of a moved issue differs from the rule's Jira
  project; offers nothing while a `CREATION_RECOVERY` is pending; hides the push from Jira while
  `JIRA_DESCRIPTION`, `POST_CREATE` or `JIRA_TRANSITION` is pending (a push from Jira would copy the intermediate
  status of an unfinished transition path to Freshworks, §30), and then labels the push from Freshworks "Retry from
  Freshworks".
- **Rule:** a new pending flag or a new handler guard must be reflected in `linkPushOptions` in the same change, and
  in the gates of the forced resync of one pair (`POST /api/integrations/:id/links/:linkId/resync`, JFSHD-104) and
  its dashboard button (`linkResyncOffered`, below).
- **Rule:** that route queues a `RESYNC_LINK` job that `resyncLink` runs with `forceFieldSync`, so it writes every
  mapped field. It refuses (409) what would throw or bypass a protection: a pair in `NEEDS_REVIEW` (only a resume
  leaves review), a pending `CREATION_RECOVERY` (the opposite side throws, the owning side would complete the creation
  forced), `MISSING_REMOTE` (the read in `resyncLink` throws 404; a push rechecks the pair instead), a pending
  `JIRA_DESCRIPTION` unless the direction is `FRESH_TO_JIRA` (Jira → Freshworks throws "awaiting Jira description image
  recovery"; Freshworks → Jira finishes the repair), and `JIRA_TO_FRESH` while `POST_CREATE` or `JIRA_TRANSITION` is
  pending (§30). It reads only the link flags, never `needsCreationRecoveryReview`. Without a direction, the
  `POST_CREATE` / `JIRA_TRANSITION` diversion of `resyncLink` applies (Freshworks → Jira, unforced, conflict policy),
  except on a `JIRA_TO_FRESH` rule: there `resyncLink` does not divert and a forced Jira → Freshworks run does not hold
  the status (`jiraStatusHeld`), so the route refuses that request too until the next ordinary Jira → Freshworks run
  drops the flag.
- **Why:** like a push, a resync that throws costs five attempts, a `FAILED` entry per attempt and alerts. The rule-wide
  resync has no such gates: it queues every link and lets the handlers refuse.
- **Rule:** the dashboard's **Resync this pair** (the expanded Synced issues row and the Inbox, JFSHD-146) calls that
  route without a direction, so the rule decides the side. `linkResyncOffered` (`src/web/parts/links.ts`) hides it
  in every state the route refuses without a direction: a rule that is missing, disabled or without both
  connections, `NEEDS_REVIEW`, `MISSING_REMOTE`, a pending `CREATION_RECOVERY` or `JIRA_DESCRIPTION`, and a pending
  `POST_CREATE` / `JIRA_TRANSITION` on a `JIRA_TO_FRESH` rule. What it cannot see (a connection that cannot be read, a
  waiting resync of the pair in the other direction) still answers 409 and is shown as the failed outcome. Its
  confirmation names the side the rule writes from, and with a pending Jira status says that `resyncLink` runs an
  unforced Freshworks → Jira check instead. The job is tracked like a push (`trackLinkJob`, `linkPushOutcome`) and
  shares the pair's busy state with the pushes, unlink and retire.
- **Why:** a button that the route refuses teaches the operator nothing. Where the button is hidden, the push buttons
  and their notes describe the state (a resume, a retry from Freshworks, a recheck of a missing record).
- **Rule:** `GET /api/links` is a whitelist and read-only; its rows come from `linkRow` (`src/services/sync/linkRow.ts`),
  which the Inbox uses too (§22). Never return link metadata, snapshots, checksums, the
  marker of `pendingMarkerCleanup` or the `expectedHash` of `pendingJiraDescription`, and never call
  `needsCreationRecoveryReview` from a read route, because it writes to the link.
- **Rule:** `GET /api/links/:id/details` (the expanded row of the Synced issues page, JFSHD-122) is the same kind of
  whitelist and only reads. Its `link` is `linkRow`; its two side states come from `linkSideState`
  (`src/services/sync/linkRow.ts`), which copies only `status`, `statusCategory`, `priority`, `assignee` and `updatedAt`
  of a snapshot, each only as a string or finite number (an object or array gives null); its runs are summaries
  without entries or payloads, whose `message` and `error` go through `redactMarkers`
  (`src/services/http/logSafety.ts`; the error through `redactError` first). It reads the rule in a try/catch and
  the connections through `connectionReader` (§25), and never calls `getClients`, a provider or the sync engine. A
  snapshot field shown there is added to `linkSideState` by name, never by copying the snapshot.
- **Why:** the snapshots also hold the summary, description and custom fields (user content; the description of a
  Freshworks creation snapshot holds the creation marker), and the `RECONCILE` entry of a reject carries the marker that
  the next attempt reuses (§28). The side states are what the hub recorded at the last sync, not live data, and the
  dashboard says so ("not read live from Jira or Freshworks").
- **Rule:** a `COMPLETED` manual job without a log run (`GET /api/logs/runs?runId=<jobId>`) only means that no log
  entry was written, not that nothing was written or checked. Paths that write remotely or refuse without
  logging: the Jira description repair (the `pendingJiraDescription` branch of `freshToJira.ts`), the creation
  marker cleanup on an unchanged checksum (`handlerSteps.ts`), a resume that no longer matches a link in review,
  and a source whose updated time is older than the snapshot (stale-source suppression in both handlers). The
  dashboard therefore says "Completed: no changes were logged" (with "; a record is still missing" when the reloaded
  pair is still `MISSING_REMOTE`).
- **Rule:** judge the outcome by the queue job first and the log run second. A failed attempt logs `FAILED` and
  the job returns to `PENDING` for a retry, and a later attempt that has nothing to do logs nothing, so the run
  alone can say `FAILED` for a job that is still retrying or that completed.
- **Rule:** a resume is finished only when the reloaded pair is no longer `NEEDS_REVIEW`. When Jira's edit screen
  rejects a mapped field, the handler writes the accepted fields but keeps `creationRecoveryNeedsReview`, and the
  run is graded `SUCCESS`. When the push ran on the Inbox, or the reloaded Synced issues page does not hold the pair
  (a filter or another page), the pair is read on its own (`GET /api/integrations/:id/links?freshTicketId=`, which
  returns `state`); the same read decides "a record is still missing". Judged on the page list alone, a resume whose
  pair had left the page read as done.
- **Rule:** the Inbox never replays a `MANUAL_SYNC` or `RESYNC_LINK` job; it offers the pair's push buttons instead (§22).
- **Known remainders:**
  - A link can keep `pendingCreationRecovery` indefinitely when the follow-up run of the owning direction returns
    before the filters (rule direction switched to the opposite one-way) or keeps failing (source deleted, a
    permanent 4xx); the
    opposite direction then throws "awaiting ... creation recovery" on every run. A filter or JQL mismatch no
    longer does this (JFSHD-98, §5).
  - Resuming a recovered Freshworks creation from Jira (API only, `resumeCreationRecovery` with `jiraKey`) copies
    status, priority, responder and mapped custom fields from the freshly created Jira issue, which usually holds
    workflow defaults (Pending becomes Open). That is the documented meaning of the action (API reference, the
    review log message and the dashboard note say so). The description keeps its images only while neither side's
    description changed since the creation: Jira still holds only the `[Image: ...]` text the creation wrote and
    the Freshworks description is the one that text was made from (JFSHD-100, §3). A description edited in Jira,
    or a Freshworks description edited during review (text, alt text or images; Freshworks polls do not reach Jira
    then), makes the resume write the Jira text, and its `[Image: ...]` text replaces the `<img>` tags. After a
    resume that kept the images the Freshworks description has no baseline, so with `syncInlineImages` the next
    Freshworks poll may transfer the image to Jira once (at most one upload; an image inside a link arrives as
    text).
  - A forced resync of one pair that returns a waiting resync job keeps that job's direction when the request has none,
    without checking it against the pair's current state (the job would run anyway). Such a job comes from a manual
    link's initial sync or an earlier per-pair resync that passed the gates when it was queued.
  - The rule-wide resync can still choose Jira for a pair with a pending `JIRA_DESCRIPTION` (`JIRA_WINS`, a newer Jira
    side under `LAST_WINS`, a `JIRA_TO_FRESH` rule); that job fails with the "awaiting Jira description image recovery"
    throw. Traced from code, not reproduced.
  - Retention can purge the resolved creation intent of a pair whose recovery is still pending (resolved, linked
    intents are purged with the failed-job retention, default 30 days); the pair then turns into review as if it
    never had a snapshot. Traced from code, not reproduced.
- **Check:** `src/tests/apiLinkResync.test.ts` (the gates of the forced resync of one pair, its tier and waiting job,
  two waiting jobs of a pair, §35),
  `src/tests/dashboardLinkStatus.test.ts` (button rules, request bodies, outcomes, the read of the pair),
  `src/tests/dashboardInbox.test.ts` (pushes on the Inbox), `src/tests/apiMigrationLinks.test.ts` (whitelist, states,
  attention filter, read-only, `state` of the pair lookup),
  `src/tests/linkedSweep.test.ts` (`pendingWork` and `isClosedLink` agree), `src/tests/linkDetailsApi.test.ts` (the
  details whitelist: exact keys, no snapshot text, checksums, signatures, markers, hash, payloads or entries, masked
  markers in runs, read-only, nulls for corrupt snapshots, unreadable credentials and a corrupt rule row),
  `src/tests/dashboardLinkInspector.test.ts` (one request per expand, late answers dropped, no payload rendered).

## 14. A completed job is not proof that both records exist

- **Rule:** a Freshworks ticket in the trash still answers its GET, with `deleted: true`. For a linked pair the Freshworks →
  Jira run treats that like a 404 (it throws one before the lock), so the pair is marked whatever the rule's deletion policy
  is (JFSHD-114). Before, such a pair went on syncing from the trashed ticket. A rule that syncs only Jira → Freshworks has no
  such run. `spam: true` is not a deletion.
- **Rule:** `missingRemote` is set and cleared only by the queue worker (the deletion policy changes only its `policy` and
  `notBefore`, through `startDeletionPolicy` and `setDeletionPolicyState`, §56). It is cleared only after
  `SyncEngine.linkRecordsReadable` read both records of the pair with the pair's own rule (a ticket reported as
  deleted or answering with another id counts as missing). Never clear it from a handler result.
- **Rule:** only `setSyncLinkMissingRemote` sets or clears the mark. An update through `saveSyncLink` keeps the stored mark
  (or its absence) whatever the saved copy carries; only a new link takes the mark it is saved with. With several
  queue slots (§35) a run of the pair can hold a copy of the link read before another slot's 404 set the mark (that
  404 comes from a read, before the failing run took the pair's lock) or before a probe cleared it, and its snapshot
  save replaced the whole metadata.
- **Rule:** the probe clears the mark only when no job of the pair met a 404 while it read. The worker numbers every
  404 of a pair (`lastNotFound`, also when the pair is already marked) and compares the number before and after the
  probe; otherwise a probe whose 200s were read before another slot's newer 404 would clear the mark and re-admit the
  missing record to the sweeps. A pair lock would not cover this: that 404 comes from a read made before its run takes
  the lock.
- **Why:** handlers return without contacting the other record on an unchanged checksum, a filter skip, conflict
  suppression or a disabled rule; a job of another rule can match the same record; a swallowed 404 also
  completes. Clearing the mark after any completed job re-admitted deleted pairs to the sweep and alerted again
  on every sweep (JFSHD-99). The check runs under the job watchdog, and a failed check (429, 5xx, timeout) keeps
  the mark without failing the job.
- What a rule does next with the surviving record is §56.
- **Known remainders:** a Jira → Freshworks run that writes to a ticket in the trash still fails with the provider's 405
  until a Freshworks read marks the pair. Any 404 marks the pair, including a 404 from a sub-resource such as an attachment
  download while both records exist (the next completed job then clears it again); a surviving-side job that does
  reach the missing record still logs `FAILED` and sends a non-permanent alert on each attempt; a one-way rule
  does not notice a deleted target while the source is unchanged. A pair with one surviving record cannot be
  retired with link delete (409); an operator can unlink it instead (§17), which leaves the surviving record as
  it is. The Inbox offers **Retire pair** only for `MISSING_REMOTE` pairs and calls the same link delete, so the
  provider reads, not the mark, decide. A sub-task job (it holds the parent's link), a migration item or an API
  operation never re-checks, so the mark stays until a later completed job of the pair.
- **Check:** `src/tests/missingRemoteProbe.test.ts` (also a save of a copy read before the mark or the clear, and a 404 during the probe, JFSHD-124), `src/tests/missingRemote.test.ts`.

## 15. Restoring an older database snapshot

- **Rule:** a database restore (see [Deployment](deployment.md#restore-procedure)) must prefer the newest backup and
  start with every integration disabled: polling starts as soon as the server listens. Before **any** rule is enabled
  again, link reconcile (`POST /api/integrations/:id/reconcile-links`,
  [Sync Engine §17](sync-engine.md#reconcile-links-after-a-restore)) must run for **every** rule, after the rules the
  snapshot lacks are recreated with their original id (`POST /api/integrations` with `id` and `enabled: false`; the id
  is in their pairing tokens), and its Activity log entries must be reviewed. Rules overlap: a rule enabled early polls
  records whose pairs belong to a rule that is not reconciled yet.
- **Rule:** reconcile links only pairs proven on both records: the same pairing token of the rule in a comment by the
  Jira connection's bot account and in a private note by the Freshworks connection's bot agent, or two cross-reference
  fields that name each other. A field-only proof is refused when the restored database says the pair was unlinked
  (admin audit, `UNLINK` log; under any key that names the issue now, also an older key of a moved issue) or another
  rule could own the pair. A record that names more than one counterpart that exists is a conflict on either side, so a
  pair's outcome never depends on which pass reaches it first. It runs only on a disabled rule: `saveRule` refuses
  to enable a rule while its `RECONCILE` task is `RUNNING` or `CANCELLING`, and the start's checks and the task row run
  with no `await` between them. It never writes to Jira or Freshworks and never lifts an ignored record. What it cannot prove is
  reported per record (`Reconcile: …`), never guessed: a token on one side only, an ID field someone typed or a pair
  unlinked later must not become a link.
- **Rule:** after a restore, never reject an uncertain creation without finding its record first (§28).
- **Rule:** after a restore, do not resume a restored migration (running ones come back `PAUSED`) or retry its failed
  records before link reconcile has run for every rule: it would sync records whose links the snapshot lacks.
- **Why:** the snapshot lacks every `sync_links` row and creation intent created after it, and its `polling_state`
  checkpoints are older. Polling then re-discovers records that were already synchronized (their links are gone) and
  creates a second Jira issue or Freshworks ticket for each; nothing in the database tells them apart, and the
  same-site check (§18) only sees links and intents that are in it. The remote records still carry what the sync wrote
  to both of them after it made the pair, so both were updated after the snapshot, and a window from the earliest
  restored checkpoint (minus the polling overlap) or from the backup time covers them. The reconcile is not held by the
  maintenance pause (§23): it writes nothing remote, and with the pause on the worker claims none of the restored jobs
  meanwhile.
- **Check:** the reconcile task's counts (`successItems` linked, `failedItems` need review) and the rule's
  `Reconcile: …` Activity log entries: `needs manual review` entries are pairs to link by hand or records to check,
  `has no pairing evidence` entries are the records that enabling the rule creates a counterpart for. Backups are only
  consistent per snapshot: never mix files (`sync.db` from one backup with `-wal` from another). Tests:
  `src/tests/pairingEvidence.test.ts` (the template round trip through ADF, the note HTML and `body_text`, author and
  privacy filters, copies and attachment notes never tokens), `src/tests/apiReconcileLinks.test.ts` (the route
  contract, the `saveRule` guard, every outcome, no remote write), `src/tests/reconcileLinksEngine.test.ts` (a
  reconciled pair creates nothing once the rule is enabled; without the reconcile it does; both on Freshservice and on
  Freshdesk, through the real client and the stored form of each product's notes).
- **Known remainders:**
  - Pairs without two-sided evidence are not linked, and enabling the rule creates a counterpart for them (reported
    when examined): the pairing comment turned off (`pairingCommentEnabled: false`) without cross-reference fields; a
    recovered creation (it writes the ID fields but no pairing comment, §5) without fields; a pairing post that failed
    (best effort); a bot account switched since the pair was made (§16: the old bot's comments no longer count); a
    pairing comment or note that was edited (unrecognised: needs review) or deleted.
  - Removed links are known only from the restored database. The admin audit (JFSHD-127, never purged) drops the
    tokens of an unlink or retire; an `UNLINK` log entry (purged by log retention) blocks only a field-only proof. A
    pair unlinked before the admin audit existed is therefore linked again by its tokens, and a field-only one once its
    `UNLINK` entry is purged too. Every pair unlinked after the snapshot is linked again: its audit row and ignored
    records are not in the snapshot.
  - Links that survived in the snapshot are no candidates, but their `synced_comments`, `synced_attachments` and
    `synced_tasks` rows written after the snapshot are gone: once the rule is enabled, each child mirrored after the
    snapshot can be duplicated once, each attachment copied after it is copied again once, and comments copied after it
    are posted again when technical signatures are off.
  - Only records updated in the window are examined: a `since` later than the snapshot misses the pairs made in
    between, and their records are not reported either.
  - A linked pair starts from the records as they are: comments made after the snapshot and never copied are recorded
    as seen and never copied, and field edits made in that gap become the baseline (copied only after the next edit).
  - Children of a linked pair without a mirror are mirrored when the rule is enabled (the outcome counts them); a child
    whose mirror marker was edited counts as unmirrored and is duplicated.
  - The Freshservice listing covers one workspace, the rule's (the primary one without a workspace), as polling does; a
    ticket elsewhere is reached only from its Jira issue (§45).
  - The pairing template is verified against what the code writes and against the note HTML the Freshdesk reference
    shows (the body in a `div`, JFSHD-191), not on a live account. If a provider returns the text differently, the
    records are unrecognised (needs review), never linked.
  - With technical signatures off, a bot-copied comment or attachment note carries no copy marker, so a token-like
    text in it that does not match the template makes its record need review (fail closed).
  - A creation intent is resolved with the proven counterpart just before the link, and reopened when the link fails;
    a restart during that link leaves it resolved, so a later creation recovers that pair instead of creating a record.
  - A rule whose stored configuration cannot be read is not considered as a possible owner of a field-only pair.
- **Rule:** a cancelled or pausing migration task (historical migration or link reconcile) stays guarded until its
  provider operation in flight has ended. `cancelMigration` only stops further calls (it drops the task from `runningTasks`) and
  marks the row `CANCELLING`, over `RUNNING` or `PAUSING` (`markMigrationStopping`, never over a final status);
  `pauseMigration` does the same with `PAUSING` (historical migrations only, over `RUNNING`). The run writes `CANCELLED`
  or `PAUSED` itself when that operation ends (`runBackgroundMigration`'s end, the `.catch` of `launch`,
  `LinkReconciler.run`'s final save or the catch of `startReconcile`). Every check that asks whether a task runs
  (`integrationIsBusy`, `hasRunningMigration`, `deleteMigrationTask`) counts `PAUSING` and `CANCELLING`
  like `RUNNING` (`hasRunningReconcile` only needs `CANCELLING`: a reconcile cannot be paused), so deleting the rule, changing its connections, enabling it after a reconcile, a new migration or
  reconcile of it and deleting the task stay refused; Clear Finished keeps it; a second cancel answers 404. A `PAUSED` task does not count as
  running. Startup turns a stored `CANCELLING` row `CANCELLED` (the operation ended with the process), a `PAUSING` one
  and a `RUNNING` historical migration with an item list `PAUSED` (never resumed by itself: the restart may be a crash
  the migration caused), and a `RUNNING` reconcile or older migration `FAILED`. A shutdown pauses migrations and cancels
  reconciles.
- **Why:** until JFSHD-152 a cancel wrote `CANCELLED` at once, while the item's sync (or the reconcile's read or link)
  was still writing: the rule could then be enabled with the reconcile's last link still being made, deleted or moved to
  other connections under a migration item that was creating records and links scoped to the old connections. A new
  status, not an in-memory flag, keeps the guards in SQLite, which `saveRule` reads synchronously right before it saves
  (no await in between) and `deleteIntegration` inside its transaction.
- **Check:** `src/tests/apiMigrationLinks.test.ts` (cancel during a deferred item sync: `CANCELLING`, delete and
  connection change refused through the routes, task delete 409, second cancel 404, start 409, then `CANCELLED`, no
  provider call after the cancel and everything accepted), `src/tests/apiReconcileLinks.test.ts` (enabling refused until
  the read in flight ends; a cancel after the final save leaves `COMPLETED`), `src/tests/queueMigration.test.ts` (restart
  recovery, `markMigrationStopping`), `src/tests/migrationResume.test.ts` (pause, resume, restart). A new exit path of a run must write a status other than
  `RUNNING`, `PAUSING` or `CANCELLING`, or the rule stays busy until a restart.

## 16. Jira scoped tokens and service accounts go through the API gateway

- **Rule:** a Jira connection with `cloudId` sends every REST call to `https://api.atlassian.com/ex/jira/{cloudId}`;
  `baseUrl` stays the site URL and is still used for `/browse/` links and the site identity. `cloudId` is only
  ever set by the server from `<baseUrl>/_edge/tenant_info`, never from a request body. On `api.atlassian.com`
  the attachment downloader sends the credential only to paths under this connection's `/ex/jira/{cloudId}/`.
- **Why:** scoped API tokens (the only kind a service account has) are rejected on the site URL. The gateway
  serves every tenant on one origin, so the usual same-origin rule alone would let a crafted attachment URL take
  the credential to another tenant's path. Using the gateway URL as `baseUrl` would write unbrowsable links into
  Freshworks.
- **Echo loop:** moving a connection to another account (e.g. a service account) changes the bot `accountId`.
  An unchanged `serviceAccountId` sent with a changed `email` is resolved again from `/myself`. Comment copies the
  *previous* bot posted no longer match the bot filter; with `technicalSignaturesEnabled: false` nothing else
  marks them, so check a markerless integration after the switch. Switch by editing the existing connection: a
  second connection to the same site is a separate link identity, guarded only by the same-site check (§18).
- **Rule (rejected credentials on the site address):** Jira Cloud answers them like an anonymous request: HTTP 404 for an
  issue and HTTP 200 with no issues and `isLast: true` for a search; only `myself` and the gateway answer 401. The
  header `X-Seraph-LoginReason: AUTHENTICATED_FAILED` is on every such answer and on none to an accepted token, so
  `JiraClient` turns it into a 401 (`rejectAnonymousAnswer`), except for a write that Jira accepted (a site can let
  anonymous users create issues): refused, it would be made again. A new Jira client must do the same.
  - **Why:** an expired token looked like "nothing changed": polling moved its checkpoint past changes it never saw, a
    migration completed with no records, and a 404 marked a pair as missing its record (§14).
  - **Checked live on 2026-12-26** with an accepted and a rejected token, on the site address and on the gateway.
- **Check:** `src/tests/jiraClient.test.ts`, `src/tests/attachmentDownloader.test.ts` and
  `src/tests/connections.test.ts` (gateway cases); live: create the connection with a service account, then run
  the attachment, inline-media and comment checks of `npm run test:live`.

## 17. Unlinking must remove the pair's work and block re-discovery

- **Rule:** removing a live link (`unlinkSyncLink`, also behind `retireSyncLink`) must, in the same
  transaction, delete the pair's `PENDING` **and** `FAILED` jobs (matched by Jira key, Freshworks id or link id),
  its `side_effect_intents` and the **resolved** creation intents of both records, matched by source **and** by the
  record they created (`rekeyMovedJiraIssue` does not change an intent's source key, so an intent under a moved
  issue's old key would otherwise survive and block every later manual link of its ticket). Unresolved intents stay: their
  remote outcome is unknown and only an operator may decide it, by Resolve (the record with the marker) or Reject
  (no record has it, §28).
- **Why:** a `FAILED` job left behind is replayed by `POST /api/queue/retry-all` against a pair that no longer
  exists; an orphaned side-effect reservation keeps pointing at a deleted link; a resolved intent makes
  `createWithRecovery` (`creationRecovery.ts`) return the old counterpart on the next creation, which silently
  re-pairs the records the operator just separated. The same leftover intent, pointing at a record that is then
  linked manually to something else, makes the next creation fail on the unique link constraint on every
  attempt, so a manual link refuses a resolved intent of another source whose result names one of its records.
- **Rule:** an unlinked record is re-discovered. Jira polling queues every key updated within the interval plus
  five minutes, so the record changed just before the unlink is created again on the other side as a new record.
  Historical migration calls the handlers directly. Suppression therefore lives in the no-link create branch of
  both handlers (`isRecordIgnored`, after the rule is chosen, Jira also by issue id), not only in the poller. The rule
  preview applies the same check (§10), so it does not propose a `CREATE` the sync would skip.
  `suppressRediscovery` is required on the unlink API, so every caller decides; the dashboard defaults it on.
- **Rule:** a manual link never re-binds an existing link: plain `INSERT`, both sides re-checked inside the
  transaction (Jira also by issue id), never `saveSyncLink`, which upserts by the Jira side.
- **Rule:** a pair is stored only under the connections and sites its records were read from. `ManualLinkService.open`
  notes `basis` (the rule's two connection ids and their sites) and the rule's revision before the reads, and `store`
  compares both under the record locks with no `await` before the transaction; a difference is `409` with `busy`. A
  bulk link request also names the `basis` of its check (`409` with `changed` otherwise), and link reconcile passes the
  one it started under. The locks include the issue id (`issueIdLockKey`, §35).
- **Why:** before JFSHD-185, a rule without links that was moved to other connections, or a connection pointed at
  another site, while the records were read got a false pair: the same key or ticket id names another record there.
  Link reconcile proves pairs through clients that keep reading the old sites, so it has to bind the pair to them. An
  issue that moved to another project while its ticket was being created was linked a second time under its new key.
- **Check:** `src/tests/apiBulkLink.test.ts` (a change during the read, another `basis`),
  `src/tests/apiManualLink.test.ts`, `src/tests/reconcileLinksEngine.test.ts`; `src/tests/manualLinkEngine.test.ts` (an
  issue that moves during its creation).
- **Rule:** a bulk link (`bulkLink.ts`) is the single link without its consents: it never lifts an ignored record
  (`refuseIgnored`, also inside `store`), refuses a pair that needs the sub-task consent and never writes to Jira or
  Freshworks (`initialDirection: NONE`, no pairing artifacts). The documented way to move from another tool is to finish
  the mappings, keep the rule off, link, then turn it on.
- **Why:** a list of pairs says nothing about each record's unlink or sub-tasks, so one confirmation cannot stand for
  them. An enabled rule creates copies of changed records whose rows are not linked yet, and a mapping changed after
  linking is applied to the linked pairs (§49).
- **Check:** `src/tests/apiBulkLink.test.ts` (ignored, sub-task and no-write cases).
- **Rule:** in the CSV of a bulk link (`src/web/csvLinkFile.ts`) only the two named columns are data. A line that a
  spreadsheet kept in one cell is taken apart at the separator of the header, and only when it is a row of one cell or
  the header names just the two columns. The report holds no semicolon, tab or line break in a cell, and writes a
  refused ticket number as text.
- **Why:** read at its commas, a semicolon file with a comma in a summary gave a pair that is not in it, or hid that two
  rows contradict each other, so one of them was linked. A spreadsheet that splits at semicolons ignores quotes inside a
  line, and one that splits at commas saves `12.000` or `108,300` as another number.
- **Check:** `src/tests/csvLinkFile.test.ts` (other columns, a report that a spreadsheet saved).
- **Known remainders (bulk link):** the check does not prove that two records belong together, and there is no bulk
  undo. With the rule on, a record that changes before its row is linked can get a new copy, and so can records of rows
  left unlinked later. Two keys of one moved issue that name the same ticket are a contradiction of the file (keep one
  row); with different tickets they are found by the issue id, but not while the issue of one of them could not be read.
  Pairs linked without artifacts carry no pairing evidence, so link reconcile cannot rebuild them after a restore (run
  the file again). Excel makes dates of the keys of a project named like a month: `MAR-2025` is saved as `Mar-25`, the
  key of another issue. As for the single manual link:
  - The rule's Freshworks routing (type, group, department, workspace), JQL filter and trigger filters are not checked.
    A linked record that does not match a filter is skipped by later syncs.
  - A creation that was resolved to one of the records but never linked, and whose marker is gone from the description,
    is refused only by the link. One that was resolved from a record of the pair to a third record does not hold the
    pair back: the link drops its intent, and the third record can later get a copy of its own.
- **Rule:** ignored records are scoped by rule; saving a rule whose Jira or Freshworks connection changed deletes
  that provider's rows, so a record with the same key or id on the new connection is not skipped. The same save
  clears the `counterpart` of the other provider's rows, which stay ignored: their former pair lives on the old
  connection, and a key or id that names it would name another record on the new one.
- **Rule:** the dashboard lifts an ignored record (Synced issues → Ignored records, **Allow re-creation**) with
  exactly one `DELETE /api/integrations/:id/ignored-records/:recordId` by the row's id and nothing else: no sync, no
  relink, no remote write. The confirmation names the rule and the connection, and the duplicate risk of the rule's
  direction. A late answer of another rule or a hidden view never changes the list shown (`ignoredSeq`), a `404`
  reloads the list with an explanation, and restoring the old pair goes through **Link existing pair**, which
  fills the form and sends nothing. The row offers it (and the question mentions it) only when the row still names
  its former pair and the rule has both connections, and it is refused while a link request runs (`linkForm.busy`):
  a new form would detach that request's answer.
- **Why:** the same Jira key or ticket number can be ignored by several rules and on several connections, and a lifted
  row makes the rule create a second copy of a record that still has its former pair; the operator must see which
  row goes. A stale answer would show the rows of a rule that is no longer selected, and a wrong row id would
  lift another record. A former pair kept across a connection change would prefill the link form with an unrelated
  record of the new connection, and the link writes pairing artifacts to it.
- **Known remainders:** unlinking a pair with unfinished work
  (review, creation recovery, a pending post-create step or marker cleanup) drops that work; a `syncintent`
  marker can stay in a remote description, and once its intent is gone it is ignored. Without suppression a
  re-created record is a new record, by design. A rule whose connection changed before JFSHD-173 keeps the former
  pair on the other side's rows (it cannot be told from a valid one); check the connection before linking it.
- **Check:** `src/tests/apiUnlinkLive.test.ts` (cleanup counts; nothing left for `retryFailedJobs` and
  `purgeExpired`; poll whose window covers a fresh update, migration and a moved Jira key create nothing with
  suppression; without it a new record is created and the old pair is not restored; a manual link lifts the
  suppression; `DELETE` also removes side-effect intents; lifting one ignored record by its row id changes nothing
  else, also after the Jira key moved; a connection change drops that provider's rows and clears the other side's
  former pair), `src/tests/dashboardIgnoredRecords.test.ts` (list, search and filters, confirmation texts, one
  `DELETE` by row id, late answers dropped, Link existing pair refused while a link runs), `src/tests/dashboardWriteSafety.test.ts`
  (`removeIgnoredRecord`), `src/tests/apiManualLink.test.ts` (refusals write
  nothing, a target-pointing resolved intent, the Jira-side link is never re-bound),
  `src/tests/deleteIntegrationCleanup.test.ts`, `src/tests/schemaMigration.test.ts`.

## 18. Two connections to the same site share one record identity

- **Rule:** a record that is linked, or being created (an open creation intent, or a resolved one whose result was
  never linked), through one connection counts as linked for every other connection of the same type with the same
  `connectionSiteKey` (Jira `baseUrl`; Freshworks domain and platform), in any integration, enabled or not. A
  Jira record also matches by issue id. `AppDatabase.sameSiteConnectionIds` lists those sibling connections and
  `AppDatabase.findSameSiteHolder` finds the holding link or non-rejected intent (open intents first). A record that
  a sibling's resolved creation produced counts too: a resolved, non-rejected intent of the opposite direction whose
  rule has a sibling connection as its target connection and whose result names the record (Jira by key or issue id,
  Freshworks by ticket id), as `insertManualSyncLink` already blocks it. Without that, a new rule would create a
  second counterpart for such a record once its `syncintent` marker was removed from the description, and with the
  marker still there it failed in `guardPendingCreationTarget` (`FAILED`, retries, alert) instead of skipping. The
  connection itself, rejected intents and legacy `''` links are never matched.
- **Rule:** a same-type connection whose stored configuration cannot be read (or whose site cannot be determined)
  counts as the same site (fail closed, JFSHD-139): its links and intents keep blocking a second counterpart, and its
  holder (`siteUnknown`) is described as `… whose configuration cannot be read, so it counts as the same Jira site`
  (or `Freshworks account`). Holder names come from the `name` column, never from a read of the configuration (§25).
  Such a connection may really be another site, where a resolved, unlinked intent is what stops a second POST once it
  can be read again; on the same site, the same intent kept would let its rule recover a second link of the record
  (the rule's own intent is exempt from the skip). So a resolved intent through such a connection, as the source of
  either record or as its rule's target holding either record as its result (also a creation of this very pair), is
  neither re-homed nor kept beside a new link: a manual link answers `409` for such a holder, and
  `insertManualSyncLink` refuses it in its transaction too (`intentPending` with `siteUnknown`), whichever holder the
  check before it met (`findSameSiteHolder` returns one). Rejected intents there do not block and are kept: the
  transaction removes creation intents only on the rule's connections and the same-site connections that can be read.
  The next step in these messages is to make that connection readable again (start with the key, replace its
  configuration on the Connections tab, or restore a backup), never to link, unlink or resolve through it.
- **Rule:** both handlers check it in the no-link create branch through `skipSameSiteRecord` (`handlerSteps.ts`)
  twice: after the trigger filters, before the remote JQL and mapping calls, and again right before
  `createWithRecovery`, with no `await` between that check and `beginCreationIntent`. A concurrent creation through
  a sibling connection (another rule, bulk migration, manual link) has therefore stored its intent or link by then.
  The record is `SKIPPED` with one log entry for every trigger, `POLLING` included
  (`SKIPPED: Not creating a duplicate: …`), and the job completes: no `FAILED` entry, alert, retry or remote write.
  The reason (`describeSameSiteHolder`) names the holder's integration, connection, link or intent and the next
  step (for a created record: `… was created from … and never linked (intent …); link that pair manually`). The rule's own creation awaiting recovery (a non-rejected intent of this integration for the record) is
  exempt: `createWithRecovery` then never POSTs. An intent of another rule on the same connection is not.
- **Rule:** the rule preview applies the same check (`sameSiteSkipReason`) and reports `SKIP` (§10). A manual link
  answers `409` for a record linked, or with an open intent, through a sibling connection, and
  `insertManualSyncLink` repeats its link and intent checks over all same-site connections in its transaction. A
  resolved, unlinked intent of a sibling whose configuration can be read does not block a manual link: linking
  re-homes the record and deletes that intent, from either record of the pair (the created record's holder is let
  through like a resolved source intent), even while its creation marker is still in the created record's
  description (`guardPendingCreationTarget`
  accepts the markers of the pair's own resolved creations; markers of open intents, rejected intents and other
  records' creations still answer `409`). The leftover marker is inert once the intent is deleted. Resolving a creation intent answers `409` when its source or target is already linked through a sibling
  connection.
- **Rule:** an operator reject (§28) releases the record in this check: a rejected intent is no holder. On the
  intent's own source connection the record is still freed only for the rule that owns the intent:
  `createWithRecovery` reads the intent of the source connection first and throws (`already reserved by integration
  …`, a `FAILED` job) for an intent of another integration, rejected or not, before any POST. A rule on a sibling
  connection has its own intent row, so it may create the record instead (for example while the owning rule is
  disabled). Either way the first new attempt reopens or begins an intent synchronously before its POST, which holds
  the record again, so the two rules do not both create it; what protects against the record of the lost request is
  only the marker search the reject ran.
- **Rule:** one counterpart per record per site, whatever the target account: an issue linked through a sibling
  Jira connection is not mirrored into another Freshworks account either (no fan-out). The `UNIQUE` constraints of
  `sync_links` stay per connection; the same-site rule is enforced in code.
- **Why:** on 2026-11-29 the switch to a Jira service account (§16) was made through a new connection to the same
  site instead of editing the existing one, with a new rule on it while the old rule was disabled. Link identity
  was scoped by connection only, so the new rule saw the issues already linked by the old rule as unlinked and
  created duplicate Freshdesk tickets for them.
- **Move procedure:** prefer editing the existing connection (§16). To move a pair to a rule on a sibling
  connection, unlink it on the old rule without suppression, then link it manually on the new rule (initial
  direction `NONE`).
- **Known remainders:** deleting a rule, or unlinking without linking again, forgets its pairs for every rule.
  `connectionSiteKey` compares addresses, so two addresses of one site (`http` and `https`, a `*.jira.com` alias,
  a custom domain, a Data Center context path) count as different sites. After `PUT /api/connections/:id` with
  `confirmSiteChange`, the connection's links join the new site's group; so do those of a connection whose unreadable
  configuration is replaced (§25), which needs the confirmation whenever it has links or intents. Locks stay per connection (the
  synchronous second check covers the race). The migration dry run's `alreadySynced` count stays per connection;
  the real run skips and reports the reason. The Freshworks poller still queues such tickets, which keeps the skip
  visible. Unlike this skip, the skip of a record linked under another integration on the same connection writes
  no log entry for `POLLING`. A resolved, unlinked intent whose created record is read through the SAME connection
  by another rule (for example two rules on one shared Freshworks connection) is not a same-site holder; only the
  `syncintent` marker in the created record protects it, through `guardPendingCreationTarget` in the handlers (a
  `FAILED` job, not a skip), and the rule preview, which does not call `guardPendingCreationTarget`, shows `CREATE`
  for it. This predates the same-site guard.
- **Rule (routing check, JFSHD-168):** the relevant rules are those whose connection on the record's side is the given
  one or one of `sameSiteConnectionIds`. A rule on a sibling that cannot be read stays listed as `UNKNOWN`, never
  dropped, and holders are collected over the same connections. A link through a connection whose site is
  unknown is marked `siteUnknown`: it blocks a second counterpart, but may be the pair of another site's record.
- **Rule (dependencies, JFSHD-178):** `AppDatabase.getConnectionDependencies` lists under `rules` only the rules that
  reference the connection's id; connections to the same site are a separate list (`sameSite`), because a change of one
  connection's credentials does not touch the rules of another. A pair is counted by its rule, once, never per direction
  or per side, and jobs by `queue_jobs.integration_id`, the column the Queue page filters by, so a number and the list it
  opens agree. The list a page loaded can be old: a refusal to delete or to move a connection carries `usedBy` read with
  the refusal, and the dashboard explains the refusal with that list, never with its own. Check:
  `src/tests/connections.test.ts` (counts equal to the filtered lists, equal names on other sites, a rule created
  meanwhile), `src/tests/dashboardConnectionDependencies.test.ts`.
- **Check:** `src/tests/connections.test.ts` (a linked issue, also under a moved key, and a linked ticket; open,
  resolved and rejected sibling intents; concurrent creations through two same-site connections, in both directions; the rule's own
  recovery, while another rule's intent on the same connection does not exempt; a record a sibling's resolved
  creation produced, with and without its marker, in both directions; no fan-out; a trigger-filtered record; `findSameSiteHolder` matching;
  an unreadable sibling connection, also one whose configuration has no site, counted as the same site for its links,
  open and resolved intents and created records, with `siteUnknown` and its wording),
  `src/tests/jiraFreshservice.test.ts` (another Jira connection that cannot be read does not block a creation), `src/tests/apiManualLink.test.ts`
  (same-site refusals, re-homing over a sibling's or the rule's own resolved intent from either side, also with its
  marker still in the description, re-homing a sibling-created pair from the created record's side and refusing that
  record with another counterpart, the transaction re-check; a resolved intent through a connection that cannot be
  read refused and kept, from either side, also when a readable sibling's resolved intent is the holder met first or the
  pair's own creation went into a connection that cannot be read, and the transaction refusing such an intent in both
  directions and removing only the intents of readable same-site connections), `src/tests/rulePreview.test.ts`, `src/tests/creationIntentApi.test.ts`; live: `Not creating a duplicate` entries
  in `sync_logs` under the new rule.

## 19. Dashboard frontend

- **Rule:** the dashboard root is `<body x-data="syncApp()">` with no `x-init="init()"`. Alpine 3 calls an
  `init()` method of an `x-data` object itself; an `x-init` that calls it again runs it twice.
- **Why:** until JFSHD-126 the body had both, so every page load started two 4-second polling loops, registered every
  `$watch` twice and sent each initial request twice (the health widget refreshed about every 8 s instead of 16 s).
- **Check:** `src/tests/dashboardBindings.test.ts` (no `x-init` on the `syncApp()` root, no `x-init` that calls
  `init()`); `src/tests/browser/dashboardSmoke.test.ts` (one `GET /api/session` per load, each initial request once,
  the next `/api/stats` 4 s later).
- **Rule:** every dashboard request goes through the API client the `syncApp()` object was created with
  (`syncApp(api = createApiClient())`, `api.request(...)`). The client refuses other origins and paths outside
  `/api/`, sends the session cookie without following redirects, and after the first 401 redirects once to
  `/login?expired=1`; its `redirecting` flag stops the 4-second poll. It reads `window`, `fetch` and `URL` when a
  request is made, never when it is created, and keeps its state in a closure (`request` works unbound).
- **Why:** a module-level redirect flag and a global `apiRequest` cannot be replaced per test once the code is bundled,
  and the tests stub the network through `context.apiRequest` (`src/tests/helpers/dashboardHarness.ts`).
- **Check:** `src/tests/dashboardApiClient.test.ts`; no bare `apiRequest(` in the dashboard code.
- **Rule:** a 401 from `GET /api/stats` sets `engineOnline` true (`fetchStats`, `src/web/parts/stats.ts`); only a
  request that fails or another error status shows `Engine unreachable`.
- **Why:** the 401 is the server's own answer: the session expired and the API client is already sending the browser
  to the login page. Counting it as offline turns the health status red and the Overview rule rows to `Unknown` until
  the page leaves (JFSHD-137).
- **Check:** `src/tests/dashboardAuditFixes.test.ts` (a 401 on every request during `init()`: one redirect, no error
  banners, `engineOnline` true).
- **Rule:** the theme script (`src/web/theme.ts`, `/assets/theme.js`) is the first `<script>` in `<head>` of
  `index.html` and `login.html`, a plain blocking `<script src>` without `defer`, `async` or `type`. It is public
  (the login page needs it before a session exists).
- **Why:** it must set the `light`/`dark` class before the first paint; a deferred or module script lets light mode
  flash dark.
- **Check:** `src/tests/dashboardAssets.test.ts`, `src/tests/sessionAuth.test.ts` (served without a session),
  `src/tests/browser/dashboardSmoke.test.ts` (the `light` class, not `dark`, on `<html>` when `<body>` is parsed, on
  `/login` and `/`).
- **Rule:** browser code lives in `src/web` and is built by `npm run build:web` (`scripts/build-web.mjs`) into the
  generated, git- and docker-ignored `public/assets`. `src/web` is excluded from both `tsconfig.json` and
  `tsconfig.build.json` (the build config replaces `exclude`, it does not extend it), has its own
  `src/web/tsconfig.json` (DOM types, `types: []`), and the Dockerfile's `web` stage runs `npm run build:web`, whose
  `public/assets` the runtime image copies (§26). Tailwind scans `src/web/**/*.ts`, so class names in browser code must be complete literals
  (`'text-red-400'`, never `'text-' + color + '-400'`); it also reads comments, so a word such as `inline` in a
  comment adds an unused utility (compare `public/tailwind.css` before and after a move). Never import `src/web` from `src/tests` or server code:
  `exclude` does not apply to imported files, so DOM code would enter the server program; tests run the built
  bundle (`builtAsset` in `src/tests/helpers/dashboardHarness.ts`).
- **Why:** a missing step ships an image without the dashboard code while the CI health check, which only probes
  `/api/health`, stays green; a purged class silently loses its style.
- **Check:** `npm run build`; the CI docker job fetches `/assets/theme.js` from the container; the dashboard tests
  fail with `run "npm run build:web"` when `public/assets` is missing or stale.
- **Rule:** an element whose text colour changes with state takes both colours from one bound expression
  (`:class="tab === item.id ? 'text-fg' : 'text-slate-400'"`), never a static `text-slate-400` in `class` with a bound
  `text-fg` added to it.
- **Why:** two utilities of the same property have the same specificity, so the later rule of `public/tailwind.css`
  wins, whatever the order in the attribute. `.text-slate-400` follows `.text-fg` there, so the active pages of the
  mobile bar and its More button kept the muted grey, and so did their inset line, which is drawn in `currentColor`
  (review of the navigation change, PR #26).
- **Check:** `src/tests/dashboardLinkStatus.test.ts` (the buttons of the mobile navigation have no static text colour
  and their bound classes give exactly one); in the browser at 390 px, the computed `color` of the active button.
- **Rule:** `public/index.html` has no inline script. The dashboard code is bundled from `src/web/dashboard.ts` into
  `/assets/dashboard.js`, a classic `<script src>` (no `defer`, `async` or `type="module"`) at the end of
  `<body>`; only that entry has a side effect: on `alpine:init` it registers `syncApp`, `lineChart` and `searchSelect`
  with `Alpine.data` (the only names an `x-data` attribute can use, see the CSP rule below), and it assigns `syncApp`,
  `lineChart` and `createApiClient` to `globalThis` for the tests. The bundle is strict-mode code (esbuild follows `strict` in
  `src/web/tsconfig.json`). `/assets/dashboard.js` is served only with a session (401 otherwise, `no-store`), like
  `index.html`: it holds the API map and tenant field ids. `theme.js` and `login.js` stay public.
- **Why:** Alpine (`defer` in `<head>`) starts right after it runs; a deferred or module dashboard script would run
  later and leave a blank dashboard, while the CI health check stays green.
- **Check:** `src/tests/dashboardAssets.test.ts` (script order), `src/tests/sessionAuth.test.ts` (gating, including
  path variants); the dashboard tests run the shipped bundle.
- **Rule:** the pages have no inline `<script>`, `on*=` handler, `javascript:` URL, `<style>` element or `style`
  attribute, and the Content Security Policy (`src/services/http/securityHeaders.ts`) is `script-src 'self'` and
  `style-src 'self'`. Page CSS lives in `public/tailwind.input.css` (built into `/tailwind.css`, shared by both pages). A
  `:style` binding uses the object form (`:style="{ width: percent + '%' }"`, which Alpine applies through CSSOM); a
  string `:style` or `setAttribute('style', …)` is blocked. Browser code sets styles through `element.style`.
- **Why:** an inline script or style is blocked without an error the CI notices; the page just stays blank or unstyled.
- **Check:** `src/tests/apiHardening.test.ts` (exact policy), `src/tests/dashboardAssets.test.ts` (no inline script,
  handler, `<style>` or `style` attribute), `src/tests/dashboardCspExpressions.test.ts` (no string `:style`),
  `src/tests/browser/dashboardSmoke.test.ts` (no `securitypolicyviolation` and no console error on any page it opens).
- **Known remainder:** `public/sync-hub-favicon.svg` keeps its inline `<style>` (theme colours, with a dark-scheme
  override). Browsers render it as an image, where the document's CSP does not apply; only opening the file directly
  shows it unstyled, with a CSP violation.
- **Rule:** an element shown and hidden through its `hidden` attribute (the login page's expired banner and error,
  `src/web/login.ts`) relies on the `[hidden]` page rule of `public/tailwind.input.css`, which is `!important`.
- **Why:** Tailwind's preflight rule for `[hidden]` has the specificity of one class, and the utilities come after
  it, so a display utility on the same element (`flex`) wins. Until JFSHD-138 the login page showed "Your session has
  expired" on every visit.
- **Check:** `src/tests/browser/dashboardSmoke.test.ts` (the banner hidden on `/login`, shown with `?expired=1`).
- **Rule:** Alpine is the CSP build (`@alpinejs/csp`, vendored as `public/vendor/alpinejs/alpine.min.js` and pinned at
  the same exact version as a devDependency). It never evaluates code: it parses each `x-*` expression with its own
  parser and resolves names only in the Alpine scope (the `x-data` components, `x-for` names, magics). An expression is
  one expression: no `?.`, `??`, arrow function, template literal, regex, `typeof`, compound assignment or second
  statement (`a; b`), and no global (`Math`, `Number`, `String`, `JSON`, `Object`, `window`, `document`). Logic goes
  into a typed method of the part that owns the state (`stageWarnings('fields')`, `linkPushBusy(link.id)`), a backdrop
  handler is `@click.self="…"`, and a dropdown that keeps local state is `x-data="searchSelect"` (`toggle(ref)`,
  `choose(selectJiraProject, p)`, `assign(row, 'jiraField', f.id)`), never an inline `x-data` object. `x-data` names
  only components registered with `Alpine.data`. The CSP build also refuses writes to DOM objects (`$el.value = …`),
  `x-html`, and binds a handler that is a bare member reference (`$refs.dialog.close`) to the scope: call it.
- **Why:** the standard build needed `'unsafe-eval'`. The CSP build rejects such an expression only at runtime, with a
  console error, and the control is dead while every test that runs the code in a VM still passes.
- **Rule:** a boolean attribute bound to a map entry that may be missing is written `:disabled="!!busy[task.id]"`, never
  `:disabled="busy[task.id]"` (JFSHD-164).
  - **Why:** Alpine turns the `undefined` of an expression that contains a dot into `''`, and an empty string sets a
    boolean attribute: every button was disabled in Chrome while the unit tests passed.
  - **Check:** the action test in `src/tests/dashboardReconcileLinks.test.ts` asserts that the value is `false`, not falsy.
- **Check:** `src/tests/dashboardCspExpressions.test.ts` (every directive of `index.html` through the installed
  package's parser, every name against the scope it runs in, the names the evaluator refuses, DOM writes, bare method
  references a handler returns, a component member that hides an enclosing one, the registered components, a
  dropdown choice through the real evaluator, the vendored file equal to the package's `dist/cdn.min.js` and its
  README checksum), `src/tests/dashboardAssets.test.ts` (the `login-page` mark of the login page, the page rules after
  every utility in the built stylesheet), `src/tests/browser/dashboardSmoke.test.ts` (no console warning, which is
  where Alpine reports an `Alpine Expression Error`, and no uncaught error).
- **Rule:** `syncApp()` (`src/web/app.ts`) builds the dashboard object from part factories with `compose()`
  (`src/web/compose.ts`), which copies property descriptors and refuses a member defined twice. Never merge parts
  with a spread, `Object.assign`, a class or a prototype; each part returns a fresh object, and `App` is an
  `interface` (a type alias over the parts is circular). Only one part defines `init`.
- **Why:** a spread or `Object.assign` reads every getter once and stores the value, so the markup stops updating
  and the `activeSweepChoice` setter is lost; prototype methods are not own keys, which the tests and Alpine's
  reactivity rely on.
- **Check:** `src/tests/dashboardShape.test.ts` (members by kind, live getters, the setter, `compose()`).
- **Rule:** a page that refreshes loads only while it is shown, entered and left through the tab watcher in `shell.ts`
  (`open…Page`/`leave…Page`). The Inbox adds no `setInterval` of its own (the Queue page keeps its 10-second refresh
  while it is shown): it reloads on the 16-second health tick only while it is the current tab, and after its own
  actions; its sidebar badge reads `inbox.total` of the health report, not a request of its own. Leaving a page bumps
  its sequence counter, so a late answer is dropped.
- **Why:** every open dashboard runs these requests, and the health and Inbox evaluations run synchronously on
  SQLite in the server's event loop; a loader per page in the background multiplies that work.
- **Check:** `src/tests/dashboardWriteSafety.test.ts` (the 4-second interval, plus the Queue refresh on the Queue tab;
  each watcher once), `src/tests/dashboardInbox.test.ts` (loads only while shown, every fourth tick).
- **Rule:** the dashboard has one 4-second timer (`setInterval(() => this.pollTick(), 4000)` in `init()`) plus the Queue
  page's 10-second one (`queueTick`) while that page is shown; there is no push channel (no SSE). The Auto-refresh
  switch (`autoRefresh`, `localStorage` `syncHub.autoRefresh`, only `'0'` turns it off, changed only through
  `setAutoRefresh`, no `$watch`) gates every page refresh, read inside the tick: `refreshPage` (Overview charts and
  recent activity, Activity logs, the Bulk migration), the Inbox reload on the health tick and
  `queueTick`. It never gates `fetchStats` (the engine state) or `fetchHealth` (the Inbox badge, the health widget, the
  maintenance banner, the rule rows' poll times, the Settings polling card: its `polling` rows are health rows, JFSHD-171, so it rides the ungated 16-second health refresh and also loads on entering the Settings tab, on Refresh and when the browser tab is shown again). Bulk migration reloads on a tick only while `migrationInProgress`
  (a task `QUEUED`, `RUNNING`, `PAUSING` or `CANCELLING` in the list, or in the open details dialog); entering its tab, a return to the browser
  tab and its own actions load it. Entering the Overview or Settings tab loads it once whatever the switch says, so a
  page shown while the switch is off never keeps the data of the dashboard's first load. `init()` registers one `visibilitychange` listener, only when
  `document.addEventListener` is a function (the test stubs have none): when the tab is shown again (not
  `loggingOut`, not `redirecting`) it calls `fetchStats` and `fetchHealth` and `refreshPage(true)`, which with the
  switch on also reloads the Inbox, the Queue page (through `queueTick`, so a load in flight is not doubled), the
  connections and the migration list; it starts no timer. A new page refresh goes into `refreshPage` (and, if it has its own timer, checks
  `autoRefresh` there), never into a new `setInterval` or a watcher on the switch.
- **Why:** an operator who switches the refresh off must still see the maintenance banner, the Inbox badge and an
  engine that stopped answering (§22, §23); the page loaders are the expensive part (§27: a text search scans up to
  100,000 log rows per refresh). A hidden tab skips the ticks, so without the listener a returning operator looks at
  the data of the moment the tab was hidden for up to 4 s (16 s for health). An SSE stream would need its own shutdown
  hook, per-heartbeat session checks and proxy settings and would bypass the API client's 401 redirect, while polling
  discovers changes every 30 s or more anyway.
- **Check:** `src/tests/dashboardAutoRefresh.test.ts` (default and strict parse, stats and health only while off on
  every tab and on the Queue tick, unchanged reloads while on, the return refresh and its guards, one listener and no
  new timer, migration only while one runs or is shown, loaded on entering the tab and after its actions, the four
  switches), `src/tests/dashboardWriteSafety.test.ts` (intervals `[4000]`, `[10000, 4000]` on the Queue tab, the
  exact watcher list).
- **Rule:** bind `:disabled` to a real boolean (`!!expr`) when the expression is a property read that can be
  `undefined`, such as a per-row entry (`:disabled="!!row.busy"`).
- **Why:** with Alpine 3.13.3 (the vendored build until JFSHD-135) a property read that yields `undefined` (`o.y`, `o[k]?.busy`) leaves the
  control disabled (`disabled="disabled"`), while a literal `undefined` or `false` does not. The Inbox Resolve form
  was disabled before its first use until its bindings got `!!`.
- **Check:** `src/tests/dashboardInbox.test.ts` (every dotted `:disabled` of the Inbox block starts with `!!`); in the
  browser, a new form is enabled before its first use.
- **Rule:** every confirmation goes through `askConfirm` (`src/web/parts/confirm.ts`) and the one top-level
  `<dialog id="confirm-dialog" x-ref="confirmDialog">` of `index.html`, never the browser's `confirm()` or
  `window.confirm()`. Busy guards stay in front of the question, busy markers are set only after a yes, and a no
  sends nothing and changes no state. The actions that leaving a page silences (`pushLink`, `unlinkLink`,
  `retireLink`, `removeIgnoredRecord`, `rejectInboxIntent`) read `linkPushSeq` before they ask and send nothing when the page was left while
  the dialog was open (`removeIgnoredRecord` also when the view or the rule changed meanwhile); `rejectInboxIntent` checks it again after its second question ("Marker search incomplete"), and
  a declined second question sends nothing more and leaves the server's error under the row. A method that asks only sometimes has no `await` on the path that does not ask (`applyRuleTemplate` on an
  untouched form applies at once). The dialog is never nested in another `<dialog>`: it opens with `showModal()` from
  `askConfirm` (no `$watch`) above the wizard or the connection dialog that asked, and Esc closes only it. Its
  `@close` answers no only while it is closed (`$el.open || answerConfirm(false)`), so a late close event cannot
  answer a newer question; a second question answers the open one no.
- **Why:** `confirm()` blocks the page and cannot show what an action deletes. Once the question is asynchronous, the
  page or the busy state can change while it is open, so the order guard, question, send no longer holds by itself.
  Without the element (`$refs` unset) `askConfirm` answers no, so a broken page never runs a destructive action.
- **Check:** `src/tests/dashboardConfirm.test.ts` (yes, no, a second question, no element, Esc and backdrop, one
  open question per dashboard object, the markup, no `confirm(` in `src/web`, the pages or the bundle, the impact
  details of each confirmation). The other dashboard suites replace `app.askConfirm` with a recorder, the same seam
  as `app.notify`: `dashboardWriteSafety.test.ts` counts the confirmations in front of every write and declines
  each, `dashboardLinkStatus.test.ts` and `dashboardManualLink.test.ts` leave the page while the dialog is open.
- **Rule:** every toast (`notify`) is drawn in the one toast region of `index.html`, `<div id="toast-region"
  x-ref="toastRegion" popover="manual">`. `keepToastsAboveDialogs()` (`src/web/parts/toasts.ts`, called once by
  `init()`) watches the `open` attribute of every `<dialog>`, moves the region into the topmost modal dialog when one
  opens, back to its place in `<body>` when the last one closes, and shows it again after each move, so it is the last
  element of the top layer. A new dialog opened with `showModal()` needs nothing for its toasts; never raise the
  region's `z-index` instead or give a dialog a toast list of its own.
- **Why:** a dialog opened with `showModal()` is in the browser's top layer, above any `z-index`, and makes everything
  outside it inert. Until this rule a toast raised while the rule editor (or any other dialog) was open stayed under
  the blurred backdrop: hard to read, its Dismiss button could not be clicked and screen readers did not announce it.
  A popover shown above the dialog but outside it is drawn on top and is still inert (Chrome hit-tests through it), so
  the region must be inside the dialog.
- **Check:** `src/tests/browser/dashboardSmoke.test.ts` (an error toast of the open rule editor is the element at its
  own centre, not covered by the editor's backdrop).
- **Rule:** a copy button goes through `copyToClipboard` (`src/web/parts/toasts.ts`), and code that shows its own
  result through `writeClipboard` (`src/web/clipboard.ts`), never through `navigator.clipboard` directly. The field it
  copies from on plain HTTP is added inside the topmost modal dialog.
- **Why:** a browser gives `navigator.clipboard` only to a secure context, which a dashboard opened as
  `http://<host>:3000` is not (`localhost` is, so it works on a developer's machine). There the buttons threw a
  `TypeError` without a word to the operator. Outside an open modal dialog everything is inert, so a field in `<body>`
  cannot be selected. A clipboard that exists and refuses is reported, not worked around.
- **Check:** `src/tests/dashboardClipboard.test.ts`, `src/tests/browser/dashboardSmoke.test.ts` (a copy in the
  migration details without `navigator.clipboard`).
- **Rule:** a scroll box (`overflow-x-auto`, `overflow-y-auto`) is `relative` when it holds `sr-only` or other
  absolutely positioned content beyond its first screen: a hidden header right of the first column, a hidden word or
  table caption down a dialog's body. A positioned element between the two (a `sticky` header) does the same.
- **Why:** `sr-only` is `position: absolute`, and a scroll box clips only what is positioned inside it. The hidden
  "Actions" header of the Queue's **Failed** view stayed at the table's full width and made the whole page scroll
  sideways, although the table scrolled in its own box; the hidden words of **Check a record** and the captions of
  **History** gave the whole dialog an empty scroll range below its end.
- **Check:** `src/tests/browser/dashboardSmoke.test.ts` (the **Failed** view at 1280, 768 and 390 px, the record check),
  `src/tests/dashboardBindings.test.ts` (the scrolling body of every dialog).
- **Rule:** the rule editor closes only through `requestCloseWizard(after?)`: the backdrop, the X button, Cancel,
  "Open connections" (which switches tab in `after`) and Esc (`@cancel.prevent`). Only a successful save sets
  `wizardOpen` false directly (and clears `wizardBaseline`). The baseline is `wizardSnapshot()`, taken at the end of
  `openWizardNew`, `openWizardEdit` and `openWizardDuplicate`: the save body from `wizardPayload()` (the builder
  `saveWizardIntegration` sends), normalised for the comparison only: keys sorted, `''`, `null`, `[]` and a missing
  key equal, a numeric string equal to its number, `isCustom` and `isFreshCustom` (the **+ Custom** picker modes)
  dropped, an unset `direction` of a status or priority row read as `BIDIRECTIONAL` (what the engine and the direction
  buttons take it for; `wizardPayload` leaves an empty direction out) and unset `syncOnCreate`/`syncOnUpdate` of field
  rows read as true. A changed form asks (`Discard unsaved changes?`, the changed wizard stages as details) and closes,
  then runs `after`, only on a yes. `isWizardDirty()` is a method, not a getter. A cancel the browser does not let the
  page prevent (`$event.cancelable` false) is not asked about: the dialog closes, and `onWizardDialogClosed()`
  (`@close`) shows a form with changes again with `showModal()` and asks; a close of our own reaches it with
  `wizardOpen` already false.
- **Why:** every close path used to set `wizardOpen = false`, so Esc or a stray backdrop click lost all edits.
  Comparing the raw form would ask about edits nobody made: opening the field settings fills row defaults, a select
  bound with `x-model.number` turns `'5'` into `5` when the same option is picked again, and the save trims filters and
  drops empty rows anyway. Chrome's close watcher does not let a page cancel a repeated Esc without user activation in
  between; asking from that cancel would open the question below the wizard that `@close` shows again.
- **Check:** `src/tests/dashboardWizardGuard.test.ts` (clean closes after opening a new, edited or copied rule; no
  change after the metadata loads, the field settings, row flags, number/string flips, empty rows and spaces; the
  changed stages; Keep editing, Discard changes and `after`; a save closes without asking; the re-open after a browser
  close; the markup and its expressions), `dashboardWriteSafety.test.ts` (a declined discard sends nothing). In the
  browser: Esc twice quickly on an edited rule leaves the editor and the question on screen.
- **Rule:** Duplicate (`openWizardDuplicate`) opens a copy through `openWizardEdit`, then deletes `id`, `createdAt`,
  `updatedAt` and `slug` (never `''`), names it `<name> (copy)` and sets `enabled: false`; `wizardDuplicate` changes
  the title and hides the template picker. The rule's ignored records are not copied.
- **Why:** the save upserts by `id`, so a copy that kept it would overwrite the original rule; the slug is unique
  (§41), so a copy that kept it would be refused with 409 on every save. An enabled copy on the
  same connections and project matches the same records: it skips every record the original links (linked under
  another integration, no log entry for `POLLING`) and new records go to whichever rule handles them first, so the
  copy starts disabled until its project, issue type or filters differ.
- **Check:** `src/tests/dashboardWizardGuard.test.ts` and `dashboardWriteSafety.test.ts` (the copy's save body has no
  `id` and `slug: null`), `src/tests/connections.test.ts` (an enabled copy creates and writes nothing for the original's records).
- **Rule:** the Status matrix lists (`jiraTransitionFields`, `jiraTransitionPaths`, `freshClosedStatuses`) stop
  adding at the API limits (20, 20, 50; value 2000 and names 255 characters; at most two intermediate statuses), the
  same parity as §11. `wizardPayload` drops only rows that are blank in every input and sends a partly filled row, so
  the server's `400` names what is missing (and opens the Status matrix stage); the initial `wizardForm` (`state.ts`)
  holds `[]` for the three lists because their blocks bind outside a row `<template>` before a rule is opened.
- **Why:** a rule saved through the API with more rows than the editor can show could not be edited, and a silently
  dropped half row would look saved.
- **Check:** `src/tests/dashboardStatusMatrix.test.ts` (caps, normalisation, the stage a rejected save opens, the
  markup), `src/tests/dashboardWizardGuard.test.ts` (an unset direction, the **+ Custom** toggles and empty rows are
  no change), `src/tests/dashboardBindings.test.ts`.
- **Rule:** the save body is the whole form (`wizardPayload()` spreads `wizardForm`), so a setting the editor does not
  show is sent back as saved; never build the body from a list of known keys. Every key of `IntegrationRule` (and of
  `userSync`, `issueLinking` and `subtaskSync`) is bound in the editor, except `id`, `createdAt`, `updatedAt`, `enabled`
  (switched on the rule list) and `issueLinking.jiraCustomFieldForFreshLink` (nothing in the engine reads it, §32). A
  new rule setting gets a control in the same change, or an entry in the test's exception list with its reason. Id and
  option pickers (user pairs and fallbacks, cross-reference fields, option value mappings; JFSHD-117) are an
  `<input list>` with a `<datalist>`: the loaded list only suggests, any value can be typed, and a saved value missing
  from the list is kept and marked (`Not in the loaded list`, an amber border). Picking a Jira user or an agent stores
  its name and e-mail with the pair; an id outside the loaded list drops them, because `jiraEmail` and `freshEmail` also
  match users (`userMapping.ts`).
- **Why:** before JFSHD-117 eleven settings could be changed only by exporting, editing and re-importing JSON, and a
  body built from known keys would have cleared them on the next save. An e-mail left on a pair whose account changed
  would match the previous person.
- **Check:** `src/tests/dashboardWizardAdvanced.test.ts` (every `IntegrationRule` key bound, an unchanged save sending
  every shown and hidden setting, a legacy rule opening clean, the user pair payload, names and e-mails, the option
  pickers and the list of options without a mapping).
- **Rule:** a date shown to the user goes through `formatDate` (ISO text, and SQLite `YYYY-MM-DD HH:MM:SS`, which is UTC
  without a zone and is read as UTC, never as browser time) or `queueDate` (the same for any value), never raw or cut text (`.replace('T', ' ')`), so it follows the Local/UTC switch
  (`timeZone`, `localStorage` `syncHub.timeZone`, changed only through `setTimeZone`, no `$watch`). Values that are UTC
  by definition stay UTC and say so: the Activity logs From/To days (§27), the daily chart buckets (`Days are in UTC`), the
  rule schedule (wall clock in the rule's own zone, §37: the rule list's `scheduleSummary` gives
  `HH:MM-HH:MM <zone>`, hours only when both ends are set because the server ignores one alone, then the days unless
  all seven and the holiday count; `scheduleHint` only adds the local window for today, and nothing when the browser's
  offset equals the rule zone's; the editor's preview names the next window in the rule's zone and adds it once in the
  dashboard's format) and the CSV/JSON exports. The hourly Throughput chart is its own
  `x-data`: its `x-effect` passes `timeZone` to the chart's `setZone`, which redraws the SVG labels.
- **Why:** before JFSHD-122 the failed-jobs card and the Bulk migration list, details and diagnostics printed UTC text
  without a zone next to local times, and the Activity logs, recent activity and the Inbox's uncertain creations read
  SQLite text as browser time (off by the browser's UTC offset). A date filter or daily bucket that followed the switch would change what a query
  or a chart means while the server keeps counting UTC days.
- **Check:** `src/tests/dashboardTimeZone.test.ts` (runs with `TZ=Asia/Kolkata`, so the two modes differ on a UTC CI
  machine; no cut date text in the markup), `src/tests/dashboardAuditLogs.test.ts` (the UTC filter labels).
- **Rule:** the operating schedule card (`src/web/parts/wizard/schedule.ts`, JFSHD-112) has no weekend checkbox: a
  rule opens with `workingDays` shown as `effectiveWorkingDays` gives them (a rule without a list shows Monday–Friday
  or every day from `workingOnWeekends`), at least one toggle stays on, and `schedulePayload` sends
  `workingOnWeekends` derived from the toggles (true when Saturday or Sunday is on) and `workingDays: null` when the
  toggles equal what that flag alone gives (Monday–Friday or every day). The preview and the rule list call the server's
  own `isWithinSchedule`, `effectiveWorkingDays` and `describeInstant` (§37), never a copy.
- **Why:** older readers of `workingOnWeekends` (exports to an older version, the live runner's sandbox check) must
  agree with the days, and a rule saved without changing its days must store no list, so it keeps its `Weekend
  execution disabled` reason and opens as no change.
- **Check:** `src/tests/dashboardSchedule.test.ts` (toggles and derived flag, an old rule opening as no change, the
  preview for a fixed clock, the rule list summary, the markup).
- **Rule:** the command palette (`src/web/parts/palette.ts`, `<dialog id="palette-dialog" x-ref="paletteDialog">`)
  opens with `showModal()` from `openPalette()` (no `$watch`), only while no other dialog is open (the wizard,
  connection, field settings, import, preview, migration details and CSV linking (`csvLinkOpen`) flags,
  `$refs.ruleHistoryDialog.open`, `$refs.confirmDialog.open`) and not after a
  login redirect or while logging out; the shortcut then keeps the browser's default, and so does any Shift or Alt
  combination (`Ctrl+Shift+K` is Firefox's Web Console). It is a top-level dialog before
  the confirmation, never nested, and closes before it acts. Every entry calls an existing helper (`tab`,
  `openInboxRule`, `openInboxConnection`, `openLinksForPair`); Manual sync is `prefillManualSync`, which fills in the
  dialog and focuses **Run sync** for a supplied record, and never calls `triggerManualSync` or sends a write. Its pair search uses its own
  members (`paletteLinks`, `paletteSeq`, `paletteTimer`, never `linksRows` or `linksSeq`), waits 300 ms, sends nothing
  under two characters, and typing or closing bumps `paletteSeq`, so a late answer is dropped.
- **Why:** `triggerManualSync` has no confirmation and its `MANUAL_SYNC` job bypasses the operating hours and the
  conflict policy (§13) and can create a counterpart for an unlinked record; one keystroke on a substring match must
  not send it (§22: no new way around a gate). Opening above the wizard would let a jump overwrite its unsaved form
  (`openWizardEdit` does not ask), and above the confirmation Esc would no longer answer only the question. Sharing the
  Synced issues members would replace the page's rows behind the palette.
- **Check:** `src/tests/dashboardPalette.test.ts` (the hotkey and its refusals, one `showModal`, the debounced and
  sequenced search, each action's helper after the close, the prefill sending nothing, only GETs in the whole flow, no
  interval or watcher, the dialog order), `src/tests/dashboardConfirm.test.ts` (the confirmation is still the last
  dialog), `src/tests/dashboardWriteSafety.test.ts` (no new write, the exact watcher list).
- **Rule:** the CSV linking dialog (`src/web/parts/csvLink.ts`, flag `csvLinkOpen`) blocks the palette, the error
  hints and the Queue overlay, and closes only through `requestCloseCsvLink()`: it asks while a check or a link run is
  active and when a row has an answer from the server, and a dialog the browser closed by itself is shown again to ask.
  Open, close, a new file and another rule bump `csvLinkSeq`, so a late answer is dropped.
- **Why:** the results exist only in the page, and a run stopped unnoticed leaves part of the file unlinked.
- **Check:** `src/tests/dashboardCsvLink.test.ts`.
- **Rule:** the rule history dialog (`src/web/parts/ruleHistory.ts`, `<dialog id="rule-history-dialog"
  x-ref="ruleHistoryDialog">`, JFSHD-127) is a top-level dialog before the palette and the confirmation, opened with
  `showModal()` by `openRuleHistory` (no `$watch`, no flag), and every list of open dialogs names it
  (`$refs.ruleHistoryDialog.open` in `openPalette` and `openErrorHint`). Every open, close and reload bumps
  `ruleHistorySeq`, so a late page for another rule or a closed dialog is dropped. **Restore** asks first
  (`askConfirm`, impact lines: keeps the connections, config slug, folder and tags, and on/off state, writes nothing to Jira or Freshworks and undoes
  nothing there, re-sends differing pairs only when each is next synced, saved as a new version), re-checks
  `ruleHistorySeq` and `ruleHistoryRestoring` after the yes, and sends `{ changeNote }` only when a note is typed. The
  palette never offers a restore.
- **Why:** a restore is a save of the whole rule; one sent for a rule the dialog no longer shows would overwrite another
  configuration. Opening the palette above the dialog would let a jump leave it open behind another page.
- **Check:** `src/tests/dashboardRuleHistory.test.ts` (load, paging, late answers, the restore body and reloads, a
  declined or abandoned question, the markup), `src/tests/dashboardConfirm.test.ts` (the impact lines),
  `src/tests/dashboardWriteSafety.test.ts` (the exact rollback body, declined, a second click),
  `src/tests/dashboardPalette.test.ts` and `src/tests/dashboardErrorHints.test.ts` (refused while it is open).
- **Rule:** the change note of a save is `wizardChangeNote`, never a key of `wizardForm`: `saveWizardIntegration` adds
  it to the body (`changeNote`, trimmed, only when not blank), so `wizardPayload()`, the unsaved-changes comparison and
  the draft preview never see it. It is cleared by `openWizardNew`/`openWizardEdit` (and so `openWizardDuplicate`) and
  after a successful save, and kept after a refused one. The rule list's enable switch posts the rule row as it is, so
  no revision field (`currentVersion` lives in the summary of `GET /api/integrations`) is ever put on a rule object.
- **Why:** the save body is the whole form (see above); a note or version stored on the rule would be sent back by the
  next save and by every enable click, and would make an untouched form look changed.
- **Check:** `src/tests/dashboardRuleHistory.test.ts` (the note in the body, not in the form or payload, not dirty, the
  resets), `src/tests/dashboardWriteSafety.test.ts` (`saveWizardIntegration change note`, the unchanged bodies without a
  note), `src/tests/dashboardWizardAdvanced.test.ts` (the editor binds only `IntegrationRule` keys under `wizardForm`).
- **Rule:** the Admin changes view is `logView === 'admin'` of the Activity logs tab (`src/web/parts/adminAudit.ts`). While
  it is shown, `fetchLogs` is not called by the tab watcher, the `logQuery` watcher, `refreshPage` or
  `refreshCurrentPage` (they load `fetchAdminAudit` instead), and the sync filters, search and export are hidden. The
  view is kept only in the URL (`#logs?view=admin&...`, parsed and written by `src/web/urlState.ts`), never in
  `syncHub.logView`; `setLogView` rewrites the URL and loads the list now shown, `setLogFilters` (Open in Activity logs,
  the Overview cards, a sync hash) returns to the stored sync view, and Back/Forward load the view the hash names. Its
  filters apply from a form (**Apply**), match exact values, and "Load older" needs a cursor (§27).
- **Why:** a text search of the sync log scans up to 100,000 rows per request (§27); refreshing it every 4 s behind a
  view that hides it would cost the event loop for nothing.
- **Check:** `src/tests/dashboardAdminAudit.test.ts` (no `/api/logs/runs` request while the view is shown, the URL
  round trip and Back/Forward, cursor paging, error states, late answers, the markup),
  `src/tests/dashboardAuditLogs.test.ts` (the sync hash format is unchanged).
- **Rule:** keep the selected rule ID in an open Manual sync dialog if a background refresh removes it from the
  eligible rules. Show that it is unavailable and require a new selection. Silently switching to Auto could send
  the record to a different site. Check the background update case in `src/tests/dashboardConnections.test.ts`.
- **Rule:** a `<select x-model>` whose options come from `<template x-for>` binds `:selected` on that option to the
  same model (`<option :value="st.name" :selected="st.name === row.jiraStatus">`). Static options need nothing.
- **Why:** Alpine sets the select's value when the model changes, not when the loop renders or reorders its options.
  The rule editor's Jira status and priority rows render their options before the project's statuses arrive; once the
  list is rebuilt the browser showed another option than the stored one ("In Progress" on rows saved as Open, Pending
  or Closed) while the saved value stayed unchanged, so a save after touching the row could store the wrong status.
- **Check:** `src/tests/dashboardBindings.test.ts` (every select with `x-for` options has `:selected`); in the browser,
  open a rule with saved statuses on the Status and Priority matrix and compare each shown option with the rule.
- **Rule:** the Bulk migration task actions follow the server, not the status names of the type. Cancel shows for a
  `RUNNING` or `PAUSING` task; Pause only for a `RUNNING` historical migration; Resume and Retry follow the task's
  `resumable` and `retryableItems` (Clear Finished names how many of the tasks it removes could still go on); Delete (in the list and the details dialog) shows for every status but `RUNNING`,
  `PAUSING` and `CANCELLING` (`isMigrationTaskActive`); Clear Finished shows while `hasFinishedMigrationTasks`, which
  counts only `COMPLETED`, `FAILED` and `CANCELLED`. A `PAUSING` or `CANCELLING` task keeps the list polling
  (`migrationInProgress`). No code writes `QUEUED`: the engine creates every task (migration and reconcile) as
  `RUNNING`, and `QUEUED` is only the column default.
- **Why:** pause and cancel act only on a task this process runs (404 otherwise), the delete routes refuse `RUNNING`,
  `PAUSING` and `CANCELLING` (409, §15) and `POST /api/migration/clear` removes only the three finished statuses.
  Before JFSHD-166 the markup compared with `'PENDING'`, a status migration tasks never have; offering Cancel for a
  stored `QUEUED` row would have left it with an action that always fails and none that works.
- **Check:** `src/tests/dashboardReconcileLinks.test.ts` (the Cancel, Delete and Clear Finished `x-show` per status and
  kind, the `CANCELLING` note), `src/tests/dashboardAutoRefresh.test.ts` (polling while a task is `CANCELLING`).
- **Rule:** the Sync rules map and the List / Map switch make no request and add no timer or `$watch`: they read
  `integrations`, `integrationSummary`, `connections` and `health` that the tab already holds, and `rulesView` is saved
  only in `localStorage` (`syncHub.rulesView`).
- **Why:** the map is a view of loaded data: the tab loads the rules and their summary on entry and after its own
  actions, and health rides the 16-second refresh. A request of its own would add a second source of truth for the
  rules, and a timer or watcher is the double-loop failure of the first entry.
- **Rule:** the map is drawn when the connection list has been loaded at least once
  (`connectionsLoaded && (!connectionsError || connections.length > 0)`), so a failed later refresh keeps the map on the
  list it holds; when no list could be loaded at all, a `role="alert"` with **Show the list** (`showRulesList()`)
  replaces it, and while the first load is in flight nothing is drawn.
- **Why:** without the connection list every rule would be drawn as *Not found*, a false problem on every chip, and the
  map makes no request to reload the list.
- **Check:** `src/tests/dashboardTopology.test.ts` (the block-visibility test: the map and alert cases per connection
  state, including an error with a list held).
- **Check:** `src/tests/dashboardTopology.test.ts` (no request and no timer while switching, drawing, selecting, keys
  and zoom; only the two buttons of the rule details call members that make requests; the source of `src/web/topology.ts`
  and `src/web/parts/topology.ts` has no `fetch`, timer, `$watch`, `requestAnimationFrame` or `ResizeObserver`).
- **Rule:** Alpine templates do not render inside `<svg>`, so the lines are drawn by `drawTopologyEdges`
  (`src/web/topology.ts`) from an `x-effect` (`drawTopology()`), with classes only (no `style` attribute, the policy is
  `style-src 'self'`); the `<svg>` takes its box from `:view-box.camel`: the HTML parser lowercases attribute names, so a
  written `:viewBox` reaches Alpine as `:viewbox`, and `.camel` turns `view-box` into the case-sensitive `viewBox`.
- **Why:** a `<template>` inside `<svg>` is parsed as an SVG element without `.content`, so `x-for` and `x-if` render
  nothing there, and a lowercase `viewbox` is ignored, so the lines would be clipped or scaled wrongly.
- **Check:** `src/tests/dashboardTopologyLayout.test.ts` (`drawTopologyEdges` output), `src/tests/dashboardTopology.test.ts`
  (`drawTopology` and its redraw when the selection or health changes; the markup binds `:view-box.camel`).
- **Rule:** `connectionSite()` in `src/web/topology.ts` mirrors `connectionSiteKey()` in `src/db/database.ts`, for the
  grouping of the map only; the two must give the same key for the same configuration.
- **Why:** `connectionSiteKey()` lives in `src/db/database.ts`, which imports `better-sqlite3` and Node modules and
  cannot be bundled for the browser (browser code may import only a server file that imports nothing outside the `web`
  stage, §26), and the map's same-site frames would disagree with the server's same-site identity (§18) if the copies
  drifted.
- **Check:** `src/tests/dashboardTopologyLayout.test.ts` (`connectionSite: key equals the server connectionSiteKey`).
- **Rule:** a rule's state text has one source, `ruleStateOf()` (`src/web/parts/overview.ts`): the Overview table, the
  Sync rules list rows, the map chips and the **Needs attention** filter (priorities 0 and 1) all call it.
  Whatever the map marks on a connection is a state too: a side without a connection, a connection that cannot be read
  and one the map draws as *Not found* (not in the list, or of the other product) are all *Check connections*. A
  connection missing from the list counts only once the list is held (`connectionsLoaded`, and no failed load that left
  the list empty: the gate of the map), so no rule shows *Check connections* before the first load. *Catching up*
  (JFSHD-171: a polled direction of an enabled, connected rule is `CATCHING_UP` in the health report) is a waiting
  state of priority 2, after *Rate limited* and before *Awaiting poll*, so the **Needs attention** filter does not
  include it; the Sync rules row also shows an amber "catching up" marker beside Last poll.
- **Why:** a second wording or threshold shows one rule as failing in one place and healthy in another; a chip that
  says *Healthy* beside a *Not found* connection is the same disagreement, and the **Needs attention** filter misses it.
- **Check:** `src/tests/dashboardTopology.test.ts` (the chip shows the list's and the Overview's state; health-driven
  states and the attention filter; a missing or wrong-product connection once the list is held),
  `src/tests/dashboardOverview.test.ts`.
- **Rule:** the Sync rules **Connection** filter offers only the listed connections, so `fetchConnections()` clears
  `ruleConnectionFilter` when a successful load no longer lists its connection; a failed load keeps the list and the
  filter.
- **Why:** a `<select>` whose value has no option shows its first option, *All connections*, while the filter still
  hides every rule.
- **Check:** `src/tests/dashboardTopology.test.ts` (a refresh of the connections drops a filter on a connection that is gone).
- **Rule:** the Sync rules list and the map iterate `filteredIntegrations`; code that must see every rule (the command
  palette, counts, Overview) reads `integrations`. Rows of rules whose configuration cannot be read (`invalid`) are listed
  above the list and above the map, in both views, always, so a page never shows nothing for a rule that exists.
- **Why:** filters hide rules; a feature built on the filtered list silently skips them, and an unreadable rule has no
  chip to draw.
- **Check:** `src/tests/dashboardTopology.test.ts` (the filters; an unreadable rule row stays listed in both views), `src/tests/dashboardPollNow.test.ts` (the invalid rows' `x-show`).
- **Known remainders (map):** (1) Freshworks targets show workspace, group, department, company and product ids, not names: names need a provider
  metadata call and the map makes none. (2) On narrow screens the map scrolls sideways; the list and the table are the
  alternative. (3) Overlaps between rules are not shown: a shared node is not a conflict (each rule has its own
  filters); the routing check (JFSHD-168) shows the overlapping rules of one record, and the map draws none. (4) Escape after selecting by a click on a
  line works only while the focus is inside the map (the line is not focusable); **Close** always works.
  (5) A site or connection frame is one contiguous box and chips are ordered by Jira project, so when the rules of two
  Freshworks connections alternate in chip order (many projects that each sync to both, with distinct targets) the
  frames stack and the later frame's lines cross the gap steeply and close together; every rule stays selectable by its
  chip and by the table, and a fix needs frames drawn in segments. (6) Selecting and moving with the arrow keys cost
  grows with elements times rules (each binding re-reads the filtered rules): about 50 ms per selection at 50 rules
  and about half a second at 200 in Chrome; the fix is to have the per-element bindings read two small fields written
  by the drawing effect.

## 20. Provider rate limits are per site; pacing never throws

- **Rule:** an HTTP 429 pauses the site it came from, never the process. `RateLimitPause`
  (`src/services/queue/rateLimitPause.ts`) is addressed by connection id, but `SyncEngine.getClients` registers every
  connection under `type + connectionSiteKey`, so connections to the same site (§18) share one pause and one pacer.
  The queue worker, polling and historical migration all go through `applyRateLimit`: pause the site, then park the
  PENDING jobs of every integration using it (`parkQueueJobsForConnections`), each site until its own end. Parking
  records `scheduled_by` `RATE_LIMIT`, the fixed deferral reason and `deferred_at` (§46).
- **Why:** Freshworks counts its limit per domain and Jira Cloud per tenant, so a pause per connection lets a sibling keep
  hitting an exhausted limit, while one pause for the process (before JFSHD-123) let a 429 from one tenant stop every
  unrelated integration for up to 15 minutes.
- **Check:** `src/tests/queueRetryPolicy.test.ts`, `src/tests/pollingRobustness.test.ts`, `src/tests/clientReuse.test.ts`.
- **Rule:** a rate limit never consumes an attempt and never moves a job to FAILED. Parking leaves attempts, priority,
  dedup key and last error alone (it writes only `scheduled_at` and the deferral columns, §46), a job claimed while one of
  its connections is paused is postponed with `postponeJob` (kind `RATE_LIMIT`), and the worker then goes straight on to the next job (`processNext` returns `true`).
- **Why:** a FAILED job of a closed pair waits a day for the next closed sweep (§12), and a failed push costs attempts,
  log entries and an alert (§13).
- **Check:** `src/tests/queueRetryPolicy.test.ts`, `src/tests/resyncQueue.test.ts` (`attempts` stays 0).
- **Rule:** a rate limit inside a run is not a failure in the log or the alerts either. The handlers' catch blocks
  (`handleJiraEvent`, `handleFreshEvent`), `handleJiraSubtask` and `itemFailure` (comment, attachment, description image
  and sub-task items) pass on an error that `classifySyncError` puts in `RATE_LIMIT` without a FAILED entry, a FAILED
  diagnostic or a failure alert, and code that wraps a provider error in its own passes a rate limit on unwrapped (the
  Freshworks → Jira description image transfer). Every caller runs the record again after the pause: the queue worker
  postpones the job (kind `RATE_LIMIT`, §46), historical migration retries the item in `withTransientRetry`, and a
  side-effect aggregate takes the rate limit as its classification (`throwSideEffectFailures`). Any other error is still
  logged and alerted; one in the same run as a rate limit keeps its item-level FAILED entry, but the run sends no alert
  until it runs again after the pause.
- **Why:** before JFSHD-210 every 429 inside a run left a FAILED entry, so Activity logs and the Overview Run success
  counted a deferred job as failed, and destinations with `notifyOnPermanentFailOnly: false` got an alert for it.
- **Check:** `src/tests/rateLimitRunOutcome.test.ts`, `src/tests/sync.test.ts`, `src/tests/descriptionRecovery.test.ts` (JFSHD-210).
- **Rule:** a rate limit ends a bulk link request without rows for the pairs that met it (`stopped.pausedUntil`), and
  the dashboard waits until then and goes on with the pairs that have no answer.
- **Why:** a `FAILED` row would ask the operator to retry pairs that nothing is wrong with.
- **Check:** `src/tests/apiBulkLink.test.ts` (HTTP 429), `src/tests/dashboardCsvLink.test.ts`.
- **Rule:** attribution depends on the error. Clients built by `getClients` tag every axios error with
  `err.connectionId`; code that rebuilds a provider error must keep `response`, `connectionId` and only an allowlist of
  rate-limit headers (`retry-after`, `x-ratelimit-reset`; never `location`), as `getAttachmentMediaId` and
  `throwSideEffectFailures` do. An untagged 429 pauses both connections of the integration (polling: the connection of
  the direction), which is safe but wider.
- **Why:** an error without its connection pauses more than needed; an error without `response` is not a rate limit at
  all and consumes attempts.
- **Check:** `src/tests/jiraClient.test.ts`, `src/tests/sideEffectRecovery.test.ts`, `src/tests/migrationEngine.test.ts`.
- **Rule:** pacing waits inside the axios request interceptor, before the request is sent, at most 10 s per request, and
  never throws. Freshworks: below 20% of `X-Ratelimit-Total` remaining, requests are spaced at the steady per-minute
  rate; at none remaining the site is held until the window ends (Freshdesk's `X-RateLimit-Account-Window-End-At`,
  otherwise 60 s; a 429 with `Retry-After` is left to the caller's pause and ends an earlier hold, so the provider's
  shorter answer wins; an empty `Remaining` counts as not sent), which the scheduler (claim, polling,
  migration) waits out like a pause, not the request. Jira:
  `X-RateLimit-NearLimit: true`, or less than 20% of `X-RateLimit-Limit` remaining, delays the next request to the
  next second.
  `stop()` (start of shutdown) ends pacing so the 60 s drain is not spent waiting.
- **Why:** a 429-shaped error from pacing would mark a creation intent `rejected` and allow a second POST (§7); long
  in-request waits would eat the 120 s polling direction budget, the 15-minute job watchdog and the shutdown drain.
- **Rule:** responses to requests of several jobs (queue slots, polling, migration) arrive out of order. The client
  interceptors pass each request's send time to `observe`; while a Freshworks hold is active, a response to a request
  sent before or at the instant the hold was armed changes neither the hold nor the spacing. Apart from a 429 with
  `Retry-After` (which replaces the hold whenever its request was sent, see above), only a response to a request sent
  after that instant can end the hold early (budget again means a new window). Without this, the late
  answer of an older request ended the hold and the worker claimed jobs for a site with no budget left (JFSHD-124
  review). A stale answer that arrives after the hold has ended still counts: a used-up budget arms a new hold, which
  the next current answer ends.
- **Check:** `src/tests/queueRetryPolicy.test.ts` (pacing arithmetic), `src/tests/freshClient.test.ts` and
  `src/tests/jiraClient.test.ts` (real axios over a loopback server: stubbing `.client` removes the interceptors).
  Seen live on 2026-11-29 (sandbox): Freshdesk sends `X-Ratelimit-Total`/`X-RateLimit-Remaining` as decimals (`50.0`)
  plus the `X-RateLimit-Account-*` window on every response; Jira Cloud through the API gateway with a scoped token
  sends `X-RateLimit-Limit`/`X-RateLimit-Remaining` (per-second burst) and `RateLimit-Policy: "jira-burst-based"` but
  no `X-RateLimit-NearLimit` while far from the limit, hence the 20% fallback.
  Seen live on 2026-12-16: Freshservice sends whole numbers and the `X-RateLimit-Account-*` window. On an endpoint with
  its own limit, such as `GET /api/v2/tickets`, `X-RateLimit-Total`/`-Remaining` carry that sublimit (140 per minute)
  and not the account's (500), while other endpoints still answer. A 429 has an empty body, `Retry-After` (58, the rest of the minute) and only
  `X-RateLimit-Sublimit-*`, no `X-RateLimit-Total`; the next request after that wait succeeded.
- **Known remainders:** Freshservice sublimits share the site's one bucket: the spacing and the hold follow a sublimit
  only until the next response from another endpoint (budget of 500 again, not a new window) resets them, so with mixed
  traffic a sublimit is normally met as a 429 with `Retry-After`; clients built per request in `src/routes`
  (connection checks, auto-map) and attachment downloads (`attachmentDownloader`) are not paced, and a downloader 429 is not classified as a rate limit;
  the metadata routes (`/api/jira/*`, `/api/fresh/metadata`) use the engine's paced clients and pause the site on a 429
  (`metadataFailure`, §33); catalogue reads send no page to a paused or held site, but the other metadata requests do
  not wait for a pause or hold already in force, so one sent during it can meet a 429;
  429s swallowed by `getEditMeta`, `createRemoteLink` and `linkRecordsReadable` feed pacing but pause nothing;
  a 429 during polling discovery still fails the cycle when the scan made no progress, and always for Jira (`lastError`, a FAILED `RECONCILE` entry when the text changes,
  which Run success counts as a failed run, and the repeated-failure alert after three cycles in a row);
  `creationRecovery.ts` drops `response` from a failed marker lookup, so a 429 there consumes an attempt; address
  aliases split one site into two buckets (§18); pauses live in memory (parked `scheduled_at` survives a restart);
  `retry-after: 0` still means 60 s unless an `X-RateLimit-Reset` (ISO date, or digits: a Unix time when above 10^9,
  otherwise seconds) gives the delay; a job already running while its Freshworks site is held is only spaced and meets
  the normal 429 path; a process killed during a pacing wait inside a create leaves an intent that needs
  reconciliation, as a kill during the HTTP call does.
- **Known remainders (concurrent queue, §35):** the `QUEUE_CONCURRENCY` slots share each site's pacing budget, so
  the wall time of a job on a throttled site grows with the number of slots using it (each wait is still capped at
  10 s per request), which brings request-heavy jobs closer to the 15-minute watchdog; lower `QUEUE_CONCURRENCY` for
  low rate-limit plans. Up to N running jobs can each meet a 429 in one throttling event, and each counts in
  `sync_hub_rate_limit_pauses_total`. With requests of several jobs in flight, a 429's `Retry-After` clears the hold
  until the caller pauses the site, and Jira `NearLimit` releases all waiting requests at the next second. All of
  these end in the normal 429 path (no attempt consumed).

## 21. Jira's issue key has two field ids

- **Rule:** every check for "this mapping's Jira field is the issue key" goes through `isJiraIssueKeyField`
  (`src/services/sync/fieldMapping.ts`, re-exported by `fieldMappers.ts`), which accepts `key` and `issuekey`, with or without a `fields.` prefix. The
  value comes from `issue.key`, never from `issue.fields`. The key is read-only in Jira, so Freshworks to Jira
  skips it. The custom/snapshot record stays keyed by the mapping's own `jiraField`. Trigger filters
  (`matchesCondition` in `src/services/sync/triggerFilters.ts`) read the key the same way.
- **Why:** the wizard lists Jira fields from `/rest/api/3/field`, where the key is `issuekey` (name "Key"); older
  rules, tests and the external importer use `key`. A check for `key` alone made an `issuekey` mapping read an
  undefined `issue.fields.issuekey`, so nothing was sent to Freshworks on create, and a trigger filter on `issuekey`
  saw an empty value (EQUALS never matched, IS_EMPTY always did).
- **Check:** `src/tests/fieldMappingEdgeCases.test.ts` covers both ids (create payload, snapshot extraction, no write
  back to Jira); `src/tests/triggerFilterGroups.test.ts` covers filters on `key`, `issuekey` and `fields.key`.

## 22. The Inbox aggregates; it never adds a way around a gate

- **Rule:** the Inbox (`src/services/health/inbox.ts`: `GET /api/inbox` and the `inbox` counts of
  `GET /api/health/details`) only reads. Pairs go through `linkRow` (`src/services/sync/linkRow.ts`), the whitelist
  `GET /api/links` uses (§13); jobs are returned without their payload (entity ids are extracted in SQL) and creation
  intents without `remote_result` or `source_snapshot`; every stored error goes through `redactError`
  (`src/services/http/logSafety.ts`). No `needsCreationRecoveryReview` (it writes), no `getClients`, no provider call.
  Connection reads for record URLs go through `connectionReader`, which gives null for credentials it cannot read, so a
  database with encrypted rows and no key never makes the Inbox or `GET /api/links` answer 500.
- **Rule:** every Inbox action is an existing gated path: pushes and resumes through `linkPushOptions`/`pushLink` (§13),
  **Resync this pair** through `linkResyncOffered`/`resyncPair` and the gated per-pair resync route (§13),
  Unlink through `unlinkLink` with suppression on by default (§17), **Retire pair** through the verifying
  `DELETE /api/integrations/:id/links/:linkId` and only for `MISSING_REMOTE` pairs (§14), Resolve through
  `POST /api/integrations/:id/creation-intents/resolve`, which checks the marker, **Reject and allow retry** through
  `POST /api/integrations/:id/creation-intents/reject`, which sends the listed marker (a changed intent answers 409),
  refuses after a server marker search finds the marker or cannot complete, and runs under the source record's lock
  with a `PROCESSING` check in its transaction (§28; no reservation delete, no create inside the request),
  Retry and Dismiss through the per-job queue routes, rule and connection fixes in the existing wizard and dialog
  (a whole-rule save, never a partial `POST /api/integrations`). Retry is offered (`retryable`) only for a
  `POLL_SYNC` job of an existing rule whose pair is neither `NEEDS_REVIEW` nor `MISSING_REMOTE`; a `MANUAL_SYNC` or
  `RESYNC_LINK` job is never replayed from the Inbox, and `note` says what to do instead.
- **Why:** replaying a manual job skips the button rules of §13 (a push against the master side, a push that throws);
  a retry under review or with a missing record fails again and costs attempts, `FAILED` log entries and an alert; a
  resolve without the marker check, a reject without the marker search or a deleted reservation can create a duplicate
  (§5, §7, §28).
- **Rule:** each `FAILED` job counts once. A listed pair owns the `FAILED` jobs of its dedup keys (`pollJobKey` of
  both records, `resyncJobKey`), a listed intent the `POLL_SYNC` job of its source; pairs take keys first, and
  `counts.jobs` is `queue.failed` minus the owned jobs. A job without a dedup key (`MANUAL_SYNC`, legacy rows) is
  always listed on its own. The queue writers and the Inbox build keys with the same helpers (`pollJobKey`,
  `resyncJobKey` in `src/db/database.ts`); a new key format must go through them.
- **Rule:** the counts run inside `GET /api/health/details`, every 16 s per open dashboard, synchronously on SQLite. They
  never read every `queue_jobs` payload or every `sync_links` metadata into JavaScript: candidate pairs are pre-filtered
  in SQL by the quoted keys of the two flags (`FLAGGED_LINK_SQL`, a superset that `linkState` then decides), and
  failed jobs are counted by dedup key. A new flag that makes `linkState` return `NEEDS_REVIEW` or `MISSING_REMOTE`
  must be added to `FLAGGED_LINK_SQL` in the same change, and `idx_sync_links_flagged` gets a new name with a DROP of the
  old one (§58).
- **Rule:** side-effect reservations and unresolved creation intents count only after `STUCK_AFTER_MS` (the 15-minute
  job watchdog, `DEFAULT_JOB_TIMEOUT_MS`), an intent earlier when its job failed. A younger one is still in flight;
  counting it would make the badge flicker on every creation and delivery.
- **Rule:** the Inbox has no timer of its own (§19): the badge reads the health report, and the page reloads only while
  it is shown.
- **Rule:** health polling problems, Inbox polling items and the `sync_hub_polling_*` gauges of `/api/metrics` cover
  the same directions: those a rule whose configuration parses still polls (`pollsDirection` in
  `src/services/health/healthReport.ts`). A direction dropped from a rule keeps its `polling_state` row, so its
  checkpoint survives a switch back, but none of the three reports it. The gauges are not filtered by enabled,
  connections, schedule or a maintenance pause, so the series stay stable; alert rules join
  `sync_hub_integration_active` for that.
- **Rule:** catching up after a partial scan (`coverage` `CATCHING_UP`, §8) is neither a `HealthProblem` nor an Inbox
  item: it advances on its own every cycle. A scan that makes no progress fails with `lastError`, which is both, so
  the operator still hears about a direction that is stuck. Do not add an Inbox group or a problem for it.
- **Why:** a frozen `lastError` or last-success time of a direction nobody polls fired Prometheus alerts for good while
  health said everything was fine (JFSHD-141).
- **Rule:** the failed-job groups (`GET /api/inbox?view=groups`, `GET /api/inbox/job-groups/:groupId`, JFSHD-172) are
  built only on request: by the Inbox page in its **By cause** view and by the drill-down, never in
  `GET /api/health/details`, `inboxSummary` or the badge path. They read every standalone `FAILED` job through the SQL
  function `inbox_job_group` (registered by `AppDatabase`; every job's error goes through that JavaScript function once per pass, while the payload stays in SQLite and one error text per group is returned), so the
  drill-down costs three passes (the group, the count, the page), about 150 ms each for 10,000 failed jobs with 1 KB
  errors. Adding grouping to the health report would put that on the 16-second refresh of every open dashboard.
- **Rule:** the groups hold exactly the standalone jobs: they take the owned keys of the same `collect` evaluation
  that `counts.jobs` comes from, so each `FAILED` job counts once, without filters the groups' `jobs` add up to
  `counts.jobs`, and switching views changes neither the counts nor the badge. A job a counted pair or intent owns stays
  under it. A new owner kind (a new way a job is counted elsewhere) must be excluded from the groups the same way, by
  adding its keys to the same set. While the `jobs` group itself is unavailable (it counts 0), nothing is grouped
  (`jobGroups: null`) and the Failed jobs card shows only `Could not be checked; see the server log`.
- **Rule:** a cause never merges different texts beyond the listed identifiers and never puts unrelated failures into a
  shared bucket. `jobCause` (`src/services/health/inboxCause.ts`) takes the text through `redactError` and
  `redactMarkers`, collapses whitespace runs, applies the template rules (a 429 loses ` Retrying in Ns.`; `No Jira
  transition to status <S> for <KEY>` keeps `No Jira transition to status <S>`; `Sync already in progress for <lock
  key>` becomes `… for <record>`), then replaces UUIDs, emails, Jira-key-shaped tokens, `#123` and `JIRA_TO_FRESH
  123` / `FRESH_TO_JIRA 123`. Field ids, status names, host names and every other number stay on purpose, so two
  required fields with the same HTTP code are two groups, and a text without a known template groups only with an
  identical text (no catch-all "unknown" group). A job without error text is a group of its own (`cause: null`). The
  category is read from the template prefix of the stored text by `errorCategoryOf`
  (`src/services/queue/errorCategory.ts`); thrown messages without an HTTP status are `UNKNOWN`, as the classifier
  made them. The group id is a SHA-256 over rule, direction, category and cause, so it stays the same while they do.
  An identifier pattern must not backtrack quadratically on a long word (the email pattern starts only where a run of
  its characters starts).
- **Rule:** the grouped view adds no action and no way around a gate. Retry and Dismiss stay per job through the
  existing queue routes, `retryable` and `note` are unchanged (a `MANUAL_SYNC` or `RESYNC_LINK` job in a group keeps its
  note), there is no group-level retry or dismiss, and a group's fix is the error hint's button (§29) run on its cause,
  or **Edit rule**. Both routes are read-only and make no provider call.
- **Why:** after a Jira required field changed, hundreds of records failed with one error, and the Inbox listed only the
  newest 100 jobs, so the scale and the other causes were hard to see. A cause that kept record ids would make every
  record its own group, and one that merged by category alone would hide a second failing field behind the first. A
  group-level retry or dismiss was left out by the maintainer's decision for JFSHD-172: each retry stays a choice per
  job, with its note.
- **Known remainders:** pending work recorded only in the link metadata is not listed (§12); a `FAILED` job whose key
  names a record the pair no longer has (a moved Jira key) is listed on its own, still counted once; after an intent is
  resolved, its old `FAILED` jobs stay until dismissed and are listed on their own unless their pair is listed (a
  reject deletes them); a job's `lastError` can contain provider field text, as on the Queue page; a rejected intent
  that a later attempt re-uses gets a new `created_at` (`setCreationIntentRejected` with `false`), so that creation
  is in flight again for 15 minutes; an integration row whose configuration cannot be parsed is one `rules`
  health problem and one Inbox rules item (`invalid: true`, listed enabled or not), and its `POLL_SYNC` jobs carry the
  note `The rule of this job has invalid configuration; restore or delete the rule first`; its jobs, pairs and creation
  intents carry its name (taken from the row's `name` column), but its intents have `ruleEnabled: false` whatever its
  `enabled`, because polling and sync skip it; see §25. For the failed-job groups: a record-specific bare number in a
  message without a template (a side-effect source id, for example) keeps such errors in one group per record; a token
  shaped like a Jira key that is not one (`UTF-8`, `ISO-8601`) shows as `<issue>`; when a provider rewords a message
  the cause and the group id change, so old and new failures are two groups; `MANUAL_SYNC`, `RESYNC_LINK` and
  `POLL_SYNC` jobs with the same cause share a group, and Retry stays per job; `firstFailedAt` and `lastFailedAt` count
  only the `FAILED` jobs still stored (retention, dismissals and retries remove older ones); a cause can contain
  provider field text, like `lastError`, and is redacted the same way.
- **Check:** `src/tests/inbox.test.ts` (groups and thresholds, the pre-filter superset, each failed job once, the retry
  notes, caps and order with exact counts, an unavailable group, the key helpers, an item for every health problem,
  a rule with invalid configuration, its pairs and intents named, also disabled and while paused),
  `src/tests/inboxApi.test.ts` (read-only byte snapshot, no metadata, payload, snapshot or unredacted error, encrypted
  rows without the key, a corrupt rule row, the query validation of both group routes, redacted causes),
  `src/tests/inboxCause.test.ts` (the classifier contract of `errorCategoryOf` and `ERROR_CATEGORIES`, cause
  normalisation per rule, the parts that stay, redaction, hints surviving normalisation, the no-backtracking
  regression, `jobGroupId`), `src/tests/inbox.test.ts` also for the groups (the 342 + 2 scenario, the 101st job, rules
  not mixed, filters and paging, no double counting with pairs and intents, notes inside a group, after retry and
  dismiss, unknown causes, the record filter, the health path never grouping, an unavailable links group, record URLs),
  `src/tests/observability.test.ts`
  (one `rules` problem per corrupt row; a dropped direction in health, the Inbox count and the polling gauges),
  `src/tests/apiSurface.test.ts` (`GET /api/links` with a pair of a corrupt
  rule), `src/tests/dashboardInbox.test.ts` (also the view switch, filters, paging and clamps, the drill-down and its
  refresh, the record search, the Activity logs jump and the markup), `src/tests/dashboardWriteSafety.test.ts`.

## 23. Maintenance holds work; it never fails or advances it

Maintenance is the manual pause (setting `maintenance_paused`, `POST /api/settings/maintenance`) and the planned one-time
windows (table `maintenance_windows`, JFSHD-186, `/api/settings/maintenance/windows`). They are stored apart, and ending
one never ends the other.

- **Rule (one gate):** `readMaintenance` in `src/db/maintenance.ts` is the only place that decides what is held: every rule
  under the pause or a window without a connection, else each rule that uses the window's connection **on either side**, so
  both directions wait (a sync reads and writes both records). Polling, the queue worker, migrations, Poll Now, manual
  link, the automatic settings check, health, the Inbox, metrics, the Queue page, the routing check and the trace context
  all ask it. The dashboard gets the held rules from the server (`maintenanceWindows[].rules`) and never matches
  connections itself.
- **Rule (nothing starts or ends a window):** a window is a row and the clock: it holds from `starts_at` (included) to
  `ends_at` (excluded), a `MANUAL` one until an operator closes it (`closed_at`). There is no timer, no "started" flag and
  no in-memory copy, so a restart in the middle of a window or after it gives the same answer. Do not add a job that
  activates windows.
- **Rule:** each background loop asks before it starts work: `isPaused()` for every rule, `isPaused(integrationId)` for
  one, and the worker's `heldRules()`. The queue worker asks at the top of `processNext`, in every slot, **before**
  `claimNextJob`; the jobs of the rules a window holds are left out of the claim (`ClaimFairness.held`), whole integrations at
  a time, so a held `MANUAL` job never blocks another rule's lower tier: no claim, no attempt, no `postponeJob`, no outcome counted, no deferral recorded; jobs that are already
  running finish normally (one may be in the middle of a creation, §5/§7). Never pause by `QueueWorker.stop()`/`start()`
  (the stop waits for every running job, up to the watchdog; a start re-arms only idle slots while a slot still
  finishing a job re-arms itself, §35; a start after a watchdog trip is a no-op) or by
  `parkQueueJobsForConnections` (it rewrites `scheduled_at` and breaks the queue order).
- **Rule:** polling checks maintenance at the top of `scan`, before each rule (before its clients are built) and each direction, and in `isActive`. A
  direction that is reading pages stops when its current page request returns, without queueing that page and without
  `completePollingCycle` (§8: the checkpoint never moves past what was queued). A dropped page abandons the whole cycle
  (`dropped`), whatever a later look at the clock says: a window can end between two looks, and a cycle completed then would
  move the checkpoint past the page nobody queued. Nothing writes the `polling_state` of a rule while
  it is held; in particular the no-clients branch (also for a connection that cannot be read) does not call
  `failPollingCycle`. Keep `PollingService.stop()` for shutdown only (it sets `stopping`, which `start()` must clear).
- **Rule:** historical migration refuses a start, resume or retry with 409 while its rule is held (also when that began while
  the start counted the items); a dry run only reads and stays allowed. A running task waits in `waitForRateLimit` before each
  listing page and each item sync, in 1 s slices so cancellation and shutdown are noticed; it stays `RUNNING`, so
  connection changes of its rule still return 409. An item whose sync already began finishes it with all its writes,
  like a running queue job; `queue.processing` does not count it. Link reconcile (§15) is the exception: it reads
  Jira and Freshworks and writes only local links, so it starts and runs while paused (`ignoreMaintenancePause`; it
  still waits for a site's rate-limit pause).
- **Rule:** manual pushes, resyncs, retries, `POST /api/sync/manual`, creation-intent resolutions and rejections and
  the initial sync of a manual link are accepted while paused; their jobs wait in the queue and run after the resume against the state
  then (normal queue semantics, §13). Rules keep `enabled`. The answer says that the job waits: `maintenance` (`detail`, `until`),
  absent when nothing holds the rule; a new route that queues work adds `waitsFor`. `POST /api/queue/retry-all` spans rules, so it
  counts the waiting jobs instead (`held`).
- **Rule:** a route that writes to Jira or Freshworks inside the request, not through the queue, must refuse while
  its rule is held, because no loop can hold it. The only one is the manual link with pairing artifacts
  (`POST /api/integrations/:id/links`, `pairingArtifacts` defaults to true: ID fields, remote link, pairing comment and
  note): 409 after the 404 of an unknown rule and before any provider call. Without artifacts the link only reads, stores
  the pair and queues its initial sync, which waits, so it stays accepted. The creation-intent resolution and rejection only read
  (the reject's marker search) and queue. A new route that writes inline needs the same check, and the docs must not promise more than the loops hold.
- **Rule:** health, the Inbox and metrics must not report the pause's own waiting as problems, and must agree.
  `buildHealthReport` reads the gate once: `report.maintenance` is the pause, `report.maintenanceWindows` the windows in
  effect; the directions of a held rule are not monitored (rows keep their data, `stale: false`, coverage `PAUSED`), and
  `report.queue.overdueSeconds` (`queueWaitOf`, null when no job has waited too long) is the one answer for the waiting-queue
  problem and the Inbox `QUEUE_STALE` item, and the number both print: the oldest due job may be one that has only just been
  released, while another rule's is the stuck one. The
  Inbox reads both from the same report, never from the database again (§22). While only some rules are held, their due jobs
  count neither in `overdueSeconds` nor in `oldestDueAgeSeconds`: a window of one connection must not look like a stuck queue, or hide
  one. Afterwards polling staleness counts from `max(lastCompletedAt, end)` and the queue wait from `min(age, now - end)`,
  `end` being the last end of a pause or window that held **that** rule (`maintenanceEnds`), so the backlog has the usual
  window to drain. That is why ended windows stay in the table; one cancelled before its start held nothing and never counts.
  Maintenance is not a `HealthProblem` (any problem makes the report `degraded` and needs an Inbox item) and not an Inbox item (it would
  count in the badge), also not a window that waits for an operator to resume it: the dashboard banner and the status label show it,
  and `sync_hub_maintenance_windows_awaiting_resume` lets monitoring alert on a forgotten one, because no other suggested
  alert shows it.
  `sync_hub_maintenance_paused` is 1 only while every rule is held, and `sync_hub_integration_active` is 0 for each held rule;
  the polling gauges stay raw, and so does the queue age after the end, so
  `sync_hub_maintenance_resumed_timestamp_seconds` (the last end of any pause or window, 0 before the first) lets alert rules count from it
  as health does (`unless on() (time() - sync_hub_maintenance_resumed_timestamp_seconds < 900)`, docs/deployment.md; 900 s is
  the queue grace, health's polling grace is max(3 × interval, 600 s)).
- **Why:** a pause that consumed attempts or failed jobs would send alerts and leave closed pairs' work for the daily
  sweep (§12, §20); a pause that advanced a checkpoint would lose the changes made during it (§8); a pause that raised
  problems would turn health `degraded` and fill the Inbox badge for a state the operator chose.
- **Rule:** the pause and the windows are persisted, so a restart while held stays held (the server logs a warning at startup), and
  they are read on every check, so no in-memory copy can disagree with the routes.
- **Rule (a window's times):** the operator writes local times of an IANA zone; the server stores instants (`localInstants` in
  `scheduleHelper.ts`, §37). A time the clock skips is refused, and one that occurs twice is refused until the request names
  its UTC offset: never pick one silently, an hour of writes into a system under maintenance is the difference. The editor
  sends the offset of an unchanged time, so an edit never moves it. An instant past the year 9999 is refused: bounds are compared
  as text, and `+010000-…` sorts before every other. The preview and the save run the same `planOf`.
- **Rule (facts stay):** once a window has started, its start and what it holds cannot change (409); its end, zone, mode
  and reason can. Moving the start or the connection would rewrite what health and metrics count from.
- **Known remainders of windows:** a window of a connection does not cover another connection to the same site; the preview
  names those (`sameSite`), and their rules go on calling a site that may be down. A rule moved to another connection during
  a window is released at once, and until its first cycle and claim its old waits can show as overdue for some seconds. A
  restored older snapshot brings its windows back: a `MANUAL` one that was closed after the snapshot holds again until it is
  ended (the banner shows it).
- **Known remainders:** a provider request already in flight when the pause starts completes, and a polling failure it
  causes is recorded as usual; a migration item whose sync had begun finishes, and nothing shows it (`processedItems` changes only
  after the item's whole sync; after a pause or cancel the task stays `PAUSING` or `CANCELLING` until that item's sync has
  ended, so only `PAUSED` or `CANCELLED` shows that it stopped writing, §15), so a maintenance that allows no write at all
  needs migrations paused or cancelled well before it; a manual link that passed the check just before the pause
  began still writes its artifacts; unresolved creation intents and side-effect reservations whose retry job waits behind
  the pause count in the Inbox once they are 15 minutes old (§22), because they really are unresolved.
- **Check:** `src/tests/maintenanceWindows.test.ts` (bounds, scope, overlaps, daylight saving, routes, worker with busy slots, polling with a page in
  flight, migration, restart, health, Inbox, metrics, Queue), `src/tests/dashboardMaintenanceWindows.test.ts`, `src/tests/maintenancePause.test.ts` (setting semantics and invalid rows, routes, the manual link 409 and
  the link without artifacts, worker, polling, migration, health with the post-resume grace, Inbox, metrics with the
  resume timestamp), `src/tests/serverLifecycle.test.ts` (persists across a restart, the started worker claims nothing
  until the resume, and the server's polling and migration engine hold too), `src/tests/dashboardHealth.test.ts`
  (banner, status label), `src/tests/dashboardWriteSafety.test.ts`.

## 24. Poll Now asks the scheduler; it never bypasses a gate

- **Rule:** `POST /api/integrations/:id/poll` only records an in-memory request (`PollingService.requestPoll`, keys
  `integrationId:direction`); the scheduler, which looks every second, takes it. The route never calls `runOnce()`: a pass
  can run for minutes, and a `scan()` rejection outside the timer's `catch` is an unhandled rejection, which is the
  fatal shutdown path of `src/server.ts`.
- **Rule:** a request makes its direction due whatever `nextRunAt` says, and nothing more. The operating hours, the site's
  rate limit (§20) and maintenance (§23) are checked first; the request is consumed only when the direction is
  taken, after those checks and before the first provider call, and put back when that cycle is abandoned without
  `completePollingCycle` or `failPollingCycle` (a pause that starts, a rule disabled, redirected or moved to another connection during it (§8); the next
  scan drops the key again if the rule no longer polls the direction, and `stop()` is not undone). Otherwise the
  operator's request is lost while `next_run_at` is unchanged. The route refuses up front what the scan would otherwise
  hold silently: 409 while the rule is held for maintenance (`maintenance` says by what and until when), for a disabled rule, without clients, when a connection of the rule cannot be read
  (the `ConnectionUnreadableError` message, §25), outside the operating schedule (`reason`,
  `nextAvailable`) and when every polled site is rate limited (`pausedUntil`); 503 when polling is not running.
- **Why:** discovery outside the hours only queues `POLL_SYNC` jobs that `assertWithinSchedule` defers anyway; a call to a
  rate-limited site earns another 429; the pause must hold every loop. Unlike manual pushes and resyncs (§23), Poll Now
  queues nothing a pause could hold, so it is refused instead of accepted.
- **Rule:** a request made while a cycle of the rule runs must survive that cycle. The cycle has already consumed its
  request and then writes a later `next_run_at` in `completePollingCycle` (or `failPollingCycle`), so writing
  `next_run_at = now` from the route would be lost; the in-memory key is not. `PollingService.current` (set for the
  direction being polled, cleared in a `finally` that also covers the early `continue`s) makes the answer
  `running: true` (and `coalesced: true`), and the `Set` makes repeated clicks one follow-up cycle. A request that is
  pending but not taken yet (a rate limit, the hours, a pass busy with other rules) answers `coalesced: true` with
  `running: false`: it still runs once, nothing follows anything, and the dashboard must say so.
- **Rule:** requests live in memory only. They are dropped at the next pass when the rule is deleted or disabled or no
  longer polls that direction, and by `stop()`. Do not persist them: the first pass after a start polls every due
  direction anyway. A forced cycle is a normal cycle: its cursor is the start of the pass (§8), and a sweep runs only
  when due (§12).
- **Rule:** the rule row reads last and next poll from the health report (16-second refresh, plus one `setTimeout` read
  five seconds after a Poll now), never from a new interval (§19). Per-rule counts are the sibling `summary` of
  `GET /api/integrations`, never fields on the rule objects: `toggleIntegration` posts a row back as it is and the wizard
  copies it. `summary.pendingJobs`/`failedJobs` count exactly what `deleteIntegration` deletes, both by
  `queue_jobs.integration_id`; keep the two queries in step. The summary is reloaded when the Sync rules tab is entered, and the delete question reloads it before it
  asks: counts shown as facts right before a destructive action must not be hours old, and a failed reload gives the
  uncounted wording, never the older numbers.
- **Known remainders:** the dashboard's Next poll does not evaluate the operating hours (it shows "due" outside them; the
  row shows the hours); a request accepted just before a gate closes waits until it opens; while a pass is busy with
  other rules (each direction up to its 120 s budget) the request waits for them. After a restart Poll Now skips the
  persisted 429 backoff: `RateLimitPause` lives in memory and is empty, while the `next_run_at` that `failPollingCycle`
  wrote from the 429 delay survives and a pending request skips `next_run_at`, so the route answers 202 and the scan
  calls a site that may still be inside its 429 window (another 429 re-pauses the site, parks its jobs again and adds
  one to the failure streak).
- **Check:** `src/tests/pollNow.test.ts` (scheduler requests, a request put back after a pause abandons its cycle,
  `running` and `coalesced`, every route status, summary counts, the links rule filter),
  `src/tests/dashboardPollNow.test.ts` (the toasts, the delete question's reload), `src/tests/dashboardLinkStatus.test.ts`
  (the tab watcher), `src/tests/dashboardWriteSafety.test.ts`.

## 25. One unreadable row never stops the other rules

- **Rule:** a reader that loops over every rule never fails on one row. `AppDatabase.getAllIntegrations` skips rows whose
  stored configuration cannot be parsed (its optional `onInvalid` callback gets each id; polling logs
  `Polling skipped invalid integration <id>` once until the row parses again). The readers that must report such rows
  use `listIntegrations()`, which returns `{ rules, invalid }`, with each invalid row as `{ id, name, enabled }` read
  from plain columns: health (one `rules` problem per row, enabled or not, also while paused), the Inbox (one rules item
  with `invalid: true` and `missing: []`) and `GET /api/integrations` (`invalid`, with `summary` counts). The export,
  the manual-sync candidates, metrics and the handlers' reads of all rules (`jiraToFresh.ts`, `freshToJira.ts`, and the
  manual link through them) rely on the skip. A per-id reader that serves other rules tolerates such a row:
  `GET /api/links` gives its pairs `integrationName: null` and no record URLs. Skipping cannot create a duplicate: link
  identity lookups are SQL, scoped by connection, and never read the rule, so a record linked under the invalid rule is
  still skipped as linked under another integration (§2, §18).
- **Rule:** a connection read throws `ConnectionUnreadableError` (`src/db/database.ts`), whose message is built from the
  row only: `<Jira|Freshworks> connection "<name>" (<id>) cannot be read: ` followed by
  `SETTINGS_ENCRYPTION_KEY is required to read stored credentials; start the service with the key they were saved with,
  or replace its configuration on the Connections tab` (an `enc:v1:` row while no key is set) or `its stored
  configuration is not valid; replace its configuration on the Connections tab, or restore the database from a backup`
  (any other decrypt or parse failure, and a configuration that parses but lacks a required field, JFSHD-208: `baseUrl`,
  `email` and `apiToken` of a Jira connection, `domain` and `apiKey` of a Freshworks one must be non-empty strings, so a
  reader may use them without a check; `REQUIRED_CONFIG_FIELDS`). The caught error is discarded. Never put the message of a decrypt or parse of
  stored content into a message, `cause`, log, `last_error`, alert or API answer: V8 quotes the input in a `JSON.parse`
  error (`Unexpected token 'S', ..."apiToken":SECRET-TOK"... is not valid JSON`), credentials included, and `redactError`
  does not catch that form. A rule row follows the same rule (JFSHD-209): `getIntegration` throws the fixed `Integration
  <id> has invalid configuration` when the row cannot be parsed, so that is the `last_error`, alert and trace text of its
  jobs.
- **Rule:** building a rule's clients is isolated per rule. Polling wraps `getClients` for each rule: a
  `ConnectionUnreadableError` gives its message, and any other error the fixed `Jira or Freshworks connection cannot be
  read`, to the no-clients branch, which records it as `lastError` on each direction of that rule with the 60 s backoff
  (no log, alert or failure streak) and continues with the next rule; the branch stays after the pause checks (§23). The
  queue worker postpones a sync job of such a rule by 60 s without an attempt (outcome `deferred`, no alert, no
  `sync_logs` entry, the message as the job's deferral reason, kind `CONNECTION`), like a job of a rule without connections, and rethrows any other
  error. Poll Now answers 409 with the message (§24), and so do (JFSHD-120) the wizard metadata routes for a connection
  of their type (`connectionOfType` in `src/routes/api.ts`: `/api/jira/*` including `GET /api/jira/createmeta` and
  `POST /api/jira/jql/test`, and `/api/fresh/metadata`) and both rule previews (`sendRulePreview`: `/:id/preview` and
  `preview-draft`). The same-site check fails closed for such a connection (§18).
- **Rule:** such a connection stays visible and can be replaced (JFSHD-142). `GET /api/connections` reads through
  `AppDatabase.listConnections`, which returns it as its row columns and the error instead of failing the list, and lists it
  as `{ id, name, type, createdAt, updatedAt, usedBy, unreadable: true, error }` (the message, no `config`).
  `POST /api/connections/:id/test` answers 409 with the message. `PUT /api/connections/:id` replaces its configuration
  whole: nothing stored is reused, so the secret is required (400 on its field otherwise), and a connection with links or
  non-rejected creation intents needs `confirmSiteChange: true` (409 with `requiresConfirmation`, before any provider
  call), because its old site cannot be compared with the new one (§18). The new configuration is tested like any other;
  `AppDatabase.replaceUnreadableConnection` writes it in a transaction that answers `concurrentModification` when the
  connection can be read by then (every write stores a readable configuration, so one that is still unreadable is
  unchanged). Without a key the replacement is stored in plaintext, like every write then, and encrypted at the next start
  with the key. `POST /api/integrations` takes the connection types from the rows and reads the configurations only for an
  enabled rule, so a rule with such a connection can be saved, and so disabled; an enabled save answers 409
  `The rule cannot be saved enabled: <message>`. The dashboard lists the connection with `Configuration cannot be read`
  and the message, hides Test, offers `Replace configuration` (the dialog requires the secret) and Delete, and the wizard
  shows it as a disabled option that is never preselected.
- **Rule (JFSHD-178):** the dependencies of such a connection (`GET /api/connections/:id/dependencies`) are read from plain
  columns, so its rules, pairs and jobs stay exact, also for a rule whose own row cannot be parsed (`unreadable: true`).
  What needs the configuration, the other connections to its site, is `null`, never an empty list, and the dashboard says
  that it is not known. No number is shown before an answer or after a failed first load. `ruleSummaryOf`, which reads a
  missing summary as zero, is not used for this.
- **Rule:** the saved alert destinations (setting `notification_config`) are read the same way. `AppDatabase.getNotifications`
  throws `NotificationsUnreadableError` (`Alert destinations cannot be read, so no failure alert is sent: ` followed by the
  key or the not-valid next step, both naming Discard on the Notifications tab) and writes nothing when the value is `enc:v1:`
  while no key is set, cannot be decrypted or parsed, or has another shape (an element that is not an object with a
  string `id`; a `webhookUrl`, an `apiKey` or a `signingSecret` that is not a string; `integrationIds` that are not an
  array of strings, because routing reads the list as it is stored: a string would match by substring, and a number or
  an object would count as an empty list, which means every rule, §38). `AlertService.sendFailureAlert` never rejects: when the destinations
  cannot be loaded it logs the reason once (`console.error`, again only after they loaded in between) and returns false.
  `AppDatabase.notificationsReadError()` reads without writing (the legacy upgrade in `getNotifications` writes) for health
  (one problem, area `alerts`) and the Inbox (system item `ALERTS_UNREADABLE`, severity error), also while paused.
  `GET /api/notifications` answers `{ notifications: [], unreadable: true, error }`, every other notification route 409 with
  the message (a `preHandler`, before anything is read or written; the destinations cannot become unreadable while the
  service runs), and `POST /api/notifications/discard` replaces them with none (409 while they can be read). The Notifications tab
  shows the message with `Discard saved destinations` and disables Add destination.
- **Rule:** the start with a key is the one reader that stops on a value it cannot decrypt, and it stops whole.
  `AppDatabase.encryptStoredSecrets` checks every `connections.config` value and `notification_config` against the key
  and throws the fixed `Stored credentials could not be decrypted; check SETTINGS_ENCRYPTION_KEY`. A key rotation (§39)
  keeps this: when such a value decrypts with neither the current nor the previous key, the start is refused with the
  same text followed by ` and SETTINGS_ENCRYPTION_KEY_PREVIOUS`, and the one transaction rolls back, so no stored value
  is changed. The legacy rows `jira_config` and `fresh_config`, which nothing reads, never stop a start, with or without
  a previous key: one that no given key decrypts is left as it is. A start without a key decrypts nothing, and the rules
  above apply.
- **Why:** JFSHD-139: one connection whose configuration could not be read (the realistic trigger is removing
  `SETTINGS_ENCRYPTION_KEY`) threw out of the polling loop, so no later rule was polled; it made the jobs of its rule use
  their attempts and fail with an alert, and, through the same-site check, failed the creations, manual links, intent
  resolutions and previews of every other rule on that provider. The `JSON.parse` text, which quotes the stored
  configuration, reached queue `last_error`, alerts and API error bodies. JFSHD-140: one integration row whose
  configuration could not be parsed made `getAllIntegrations` throw, so health, the Inbox, metrics, the rule list, the
  export and manual sync answered 500 and the creations of every rule failed (the handlers read all rules to look for
  links); `GET /api/links` answered 500 whenever a pair of that rule was on the page. JFSHD-142: one such connection
  made `GET /api/connections` answer 500, so the Connections tab did not load, and it could not be tested or replaced; a
  rule using it could not even be saved disabled. With the key removed, the encrypted `notification_config` made every
  notification route answer 500 and `sendFailureAlert` reject: the backup timer's `void` call became an
  `unhandledRejection`, which shuts the service down, and the sync handlers, which await the alert before they rethrow,
  lost their own error (a 404 was retried as an unknown error). A `notification_config` that did not parse was silently
  replaced with `[]`, and an array with a string element was spread character by character into the API answer.
- **Check:** `src/tests/pollingRobustness.test.ts` (a rule whose connection cannot be read is recorded and skipped while
  later rules are polled, with the backoff, its health problems and Inbox items, and no stored text in polling state,
  health, the Inbox or the console; an encrypted connection without the key; a client that cannot be built for another
  reason gets the fixed fallback text), `src/tests/maintenancePause.test.ts`
  (nothing written while paused, also for a connection that cannot be read), `src/tests/queueConnectionDeferral.test.ts`
  (postponed without an attempt, fixed deferral reason and `last_error` untouched, the worker going straight on to other jobs; any other client error
  takes the normal retry path), `src/tests/pollNow.test.ts` (409 without the stored text),
  `src/tests/connections.test.ts` (fixed messages from every connection read; an unreadable sibling, also one whose
  configuration has no site, counts as the same site for its links, intents and created records),
  `src/tests/jiraFreshservice.test.ts` (creations of a valid rule beside an unreadable connection or a corrupt rule
  row, both directions), `src/tests/apiManualLink.test.ts` (a manual link in both situations; a record held through a
  connection that cannot be read refused, also by a resolved intent, which is kept, whichever holder is met first),
  `src/tests/deleteIntegrationCleanup.test.ts` (the skip and `listIntegrations`), `src/tests/observability.test.ts` (one
  `rules` problem, metrics still render), `src/tests/inbox.test.ts` and `src/tests/inboxApi.test.ts` (the invalid rules
  item, also disabled and while paused, its job note, and its pairs and intents named), `src/tests/apiSurface.test.ts`
  (rule list, export, manual sync, links and delete with a corrupt row), `src/tests/dashboardPollNow.test.ts` (the
  invalid rows and their Delete), `src/tests/dashboardLinkStatus.test.ts`
  (health area `rules` opens Sync rules), `src/tests/dashboardInbox.test.ts` (the invalid branch of the rules group).
  JFSHD-208: `src/tests/connections.test.ts` (each required field missing, blank or not a string; the list, the 409 of the
  test and the replacement of such a connection), `src/tests/inboxApi.test.ts` (the Queue, Activity logs, Synced issues,
  the Inbox and health answer 200, with null URLs for the unreadable side only), `src/tests/queueConnectionDeferral.test.ts`
  (deferred like text that does not parse). JFSHD-209: `src/tests/inboxApi.test.ts` (a job of an invalid rule retries and
  fails with the fixed text, with nothing stored in `last_error`, the alert, the console, the Queue or the Inbox).
  JFSHD-142: `src/tests/connections.test.ts` (the list with unreadable rows in place and no `config`, the test 409; the
  replacement: the secret and type 400s and the confirmation 409 before any provider call, verification with the
  submitted secret only, the scoped-token cloud ID, and the concurrent repair, deletion and new records during
  verification; a rule saved disabled, the enabled 409, the type error first), `src/tests/unreadableNotifications.test.ts`
  (the list, the 409 of every other notification route and the discard; `KEY_MISSING`, `DAMAGED` and other shapes left
  unwritten and unquoted, also a `signingSecret` that is not a string and `integrationIds` that are not an array of
  strings; the legacy upgrade; `sendFailureAlert` resolving false and logging once; the health problem
  and Inbox item, also while paused; a sync handler keeping its own error), `src/tests/settingsEncryption.test.ts` (a new
  key after a lost one, the unread legacy rows never stopping a start, also during a key rotation; a rotation refused
  and every row left as it was when a value that is read decrypts with neither key), `src/tests/dashboardConnections.test.ts` (the card, the
  replacement dialog, its request and confirmation, the pickers), `src/tests/dashboardAlerts.test.ts` (the reason, Add
  destination disabled, the discard), `src/tests/dashboardWriteSafety.test.ts` (the replacement and discard requests and their
  confirmations), `src/tests/dashboardInbox.test.ts` (`ALERTS_UNREADABLE` opens Notifications, the Notifications tab reloads on entry,
  Edit connection opens the replacement dialog) and `src/tests/dashboardLinkStatus.test.ts` (health area `alerts` opens
  Notifications). JFSHD-120: `src/tests/apiRulePreview.test.ts` (409 without the stored text and no provider call from both
  previews, the JQL test, the create screen and `/api/fresh/metadata`; 400 for an unreadable connection of the other type).
  A test that stores a broken value uses one V8 quotes (`SECRET-TOKEN-123`, `{"x":SECRET-FIELD`) and asserts that no
  output matches it.
- **Known remainders:** a replacement keeps nothing of the unreadable configuration: the bot identity
  (`serviceAccountId` or `serviceAgentId`) comes from the form or is resolved again by the connection test, as for a new
  connection, so enter the old one when the account is not the one the test signs in with. An unreadable connection that
  no enabled rule uses inside its operating hours shows only on the Connections tab. The `ENCRYPTION_KEY_MISSING` Inbox
  item and the startup warning still say that credentials are stored unencrypted when encrypted rows exist, and no
  metric reports unreadable alert destinations. The wizard still falls back silently to its default lists when a
  metadata route answers 409 (Test JQL and both previews show the message). The rule whose connection cannot be read
  still fails on its other routes: auto-map,
  `DELETE /api/integrations/:id/links/:linkId` and manual link answer the generic `500 {"error":"Internal server error"}`
  of `safeErrorHandler` (`src/server.ts`, `src/services/http/logSafety.ts`), with the fixed text in the server log only;
  a creation-intent resolution answers 502 with the route's own fixed text, a resync 400 and a migration dry run or start
  500, both with the fixed text in the body. Its jobs wait without an alert, postponed every 60 s, until the connection
  can be read or the rule is deleted; only its polling health problems and Inbox items show it, and those only while the
  rule is enabled and inside its operating hours. Routes that name an invalid rule row itself still fail:
  `GET /api/integrations/:id`, `/:id/export`, `/:id/links`, `/:id/poll`, `/:id/preview`, `/:id/creation-intents`, a
  draft preview with its id and a save over it answer the generic 500, with the fixed `Integration <id> has invalid configuration` in the server log only, and a creation-intent resolution
  answers 502 with its fixed text. `POST /api/integrations/:id/resync` and an external import over its id answer 400, and
  a migration dry run or start 500, with the same fixed text in the body. Most test fixtures register the routes without `safeErrorHandler`, so there these 500 bodies
  carry the message (Fastify's default). Only `DELETE /api/integrations/:id` works: it parses the row only for the snapshot of
  its `DELETE` revision and tolerates a failure there (that revision, like the upgrade's baseline of such a row, has no snapshot, never the stored text), and
  `GET /api/integrations/:id/revisions` lists its history; a rollback over it answers 409 with a fixed text (§40).
  Jobs of an invalid rule retry and then fail with an alert; one that failed before JFSHD-209 keeps the parse text in its
  `last_error` until it runs again or is removed. A damaged `sync_links.metadata` or `creation_intents` snapshot still
  throws the parser's own message, which reaches the `last_error` and alert of the job that reads it.
  Deleting an invalid rule forgets its pairs (§18);
  restoring the database from a backup keeps them. `GET /api/integrations/export` leaves invalid rows out without a note
  in the file. Failing closed can over-block: a record whose key or ticket id matches a link or intent on an unreadable
  connection to a different site is `SKIPPED` until that connection can be read and the record is synced again, and its
  manual link answers `409`, also when the holder there is a resolved intent, which on a readable sibling would be
  re-homed (§18). For a rule whose Jira connection cannot be read, the Inbox `FRESH_TO_JIRA` polling item names the
  Freshworks connection as the polled side; its `lastError` names the unreadable one.

## 26. Docker build stages copy only their own inputs

- **Rule:** the `Dockerfile` splits the build by input so an edit reruns only what reads it. `deps` copies only
  `package.json` and `package-lock.json` before `npm ci`; `prod-deps` (`npm prune --omit=dev`), `css`, `web` and
  `server` each start from `deps`. `css` copies `tailwind.config.cjs`, `public` and `src/web` (the Tailwind `content`
  paths); `web` copies `scripts/build-web.mjs`, `src/types`, `src/services/sync/scheduleHelper.ts` (the operating
  schedule check the rule editor's preview imports, §37), `src/services/sync/fieldMapping.ts` (the field
  classification the editor's warnings import, §43), `src/services/sync/triggerFilterText.ts` (the condition texts of the
  field rows, §57), `src/services/sync/statusPriorityRules.ts` (the status and priority
  decisions the mapping diagram imports, §55), `src/services/sync/contentVisibility.ts` (the visibility rules the
  data visibility report imports, §4), `src/services/config/ruleOrganization.ts` (the folder and tag
  normalization the Sync rules page imports, §47), `src/services/queue/errorCategory.ts` (the error category of the
  diagnostic summary, §54), `src/services/http/csv.ts` (the CSV cell of the bulk rule preview's export, §10, and of the CSV linking report, §17) and
  `src/web`; `server` copies the tsconfigs and the src
  entries `tsconfig.build.json` compiles, one by one: `src/server.ts`, `src/types`, `src/db`, `src/routes`,
  `src/services`, `src/cli` (so a `src/web` or test edit never reruns `tsc`). The runtime image copies `node_modules` first and
  `dist` last. When a build step gains an input (a new Tailwind `content` path, a file `build-web.mjs` reads, a folder
  outside `src/web` and `src/types` that browser code imports (or, like `scheduleHelper.ts`, a single server
  file it imports, which must then import nothing outside the `web` stage), a new top-level entry under `src` for the server), add
  it to that stage's `COPY` lines in the same change. Generated files under copied paths are docker-ignored
  (`public/tailwind.css`, `public/assets`).
- **Why:** with one build step after `COPY src` and `COPY public`, any edit (a test, a local `npm run dev:css` output,
  a tsconfig, which was copied before `npm ci`) reran the whole build, and `npm ci` too for a tsconfig. A missing input
  fails differently per stage: the web type check and the server build fail loudly (`Cannot find module`), except for
  an entry file nothing imports, which would be missing from `dist` (`dist/cli/syncHub.js`, the `sync-hub` CLI of
  §41, is one: the server never imports `src/cli`); Tailwind does not fail: a `content` path absent from the `css` stage silently drops its classes from the
  image's `public/tailwind.css`.
- **Check:** the CI docker job (and the release smoke test) builds the image, probes `/api/health` and `/assets/*.js`
  and runs `node dist/cli/syncHub.js config export` in the container. A local `npm run build:web` or `npm test` sees the
  whole tree and never misses an input, so after browser code gains an import from outside `src/web` and `src/types`
  run `docker build --target web .` (JFSHD-201 failed only in the CI docker job). After changing the Tailwind
  `content` paths, compare the image's CSS with a local build:
  `docker run --rm --entrypoint cat <image> /app/public/tailwind.css | cmp - public/tailwind.css` after
  `npm run build:css`.
- **Data directory owner:** the runtime image runs as `node` (UID 1000) and the compose file bind-mounts `./data`.
  A `./data` that Docker created as `root:root` on first start makes the container crash-loop with `unable to open
  database file`. Check: `ls -ld data` shows owner UID 1000; fix with `chown -R 1000:1000 data`
  (`deployment.md`, Data Directory Permissions).

## 27. Audit log search is bounded; a short page is not the end

- **Rule:** `GET /api/logs/runs` and `GET /api/logs/export` run synchronously on SQLite in the server's event loop, so
  no log query may scan the whole `sync_logs` table in one call. An exact record reference in `q` (a Jira key, or
  `#123`/`123` for a Freshworks ticket) walks `idx_logs_jira_key` / `idx_logs_fresh_id` in rowid order; any other
  search walks rowid windows of 5,000 and stops after `LOG_SCAN_BUDGET` rowids per request, returning the runs found so
  far with a non-null `nextCursor`. The export pages through the same search and yields the event loop between pages
  (at most `LOG_EXPORT_MAX_RUNS` runs). A new filter must keep one of these two shapes: an indexed equality walked in
  rowid order, or a predicate checked inside the bounded window.
- **Rule:** a page with fewer runs than `limit` (even zero) and a non-null `nextCursor` means "nothing in the slice
  scanned so far", not "no matches". The dashboard keeps "Load older" available and never shows a final empty state
  until `nextCursor` is `null`.
- **Rule:** a run is listed at its newest *matching* entry; the next page (`cursor`) skips a run that has a matching
  entry at or above the cursor, so a run whose entries straddle a page boundary appears once. The status filter grades
  the whole run (latest attempt), not the matching entries; listed runs always carry all their entries.
- **Rule:** CSV export cells go through `csvCell`: a cell starting with `=`, `+`, `-`, `@`, tab or CR gets a leading
  `'` (spreadsheet formula injection; log messages and errors contain provider text), then RFC 4180 quoting.
- **Rule:** record URLs on runs and queue jobs (`jiraUrl`, `freshUrl`) are resolved from the rule's connections at read
  time and are `null` when the rule or connection is missing or cannot be read (§25); a list never fails because of a
  URL. The logs page offers no push of its own: "Show in Synced issues" leads to the gated push buttons (§13).
- **Rule:** a failed or refused load is said, never shown as an empty log: `logsError` (list and summary) for the Audit
  logs, `recentRunsFailed` for the recent activity; a From date after the To date is not sent at all; "Load older" needs
  a cursor. A 401 stays silent (the API client is redirecting to the login page). Date bounds are checked part by part
  (`Date.parse` rolls `2026-02-30` over to March) and capped at year 9999 (`toISOString` writes `+010000-…`, which sorts
  below every `created_at`).
- **Rule:** a pair, and the quick actions of a sub-task run, are named by the parent's record: a `SYNC_SUBTASK` run
  carries the sub-task's Jira key with the parent's ticket, so its key and URL never stand for the pair
  (`groupedRuns`, `logRecordKey`).
- **Rule:** the history of a pair (the `runs` of `GET /api/links/:id/details` and its "Open in Activity logs") is the
  indexed search of its Freshworks ticket under its rule (`q: '#<ticket>'` with `integrationId`): the ticket id stays
  when the Jira issue moves (`rekeyMovedJiraIssue`), and sub-task runs carry the parent's ticket. Never search the
  pair by `jira_key OR fresh_id`: SQLite answers it with a multi-index OR and a temporary B-tree that reads and sorts
  every match.
- **Known remainders:** `jiraUrl`/`freshUrl` of old runs follow the rule's *current* connections (the log does not
  record the site), so after a rule moves to another connection or a connection moves site (`confirmSiteChange`), old
  keys link to the new site. "Show in Synced issues" searches the Synced issues list, whose `q` is a substring match, so
  the pair can share the result with similar keys (`FS-1`, `FS-10…`); an exact key or ticket id is listed first
  (`listSyncLinks`), so neither the page nor the palette's eight results lose it to newer partial matches. The history
  of a pair also lists the runs of an earlier pair of the same ticket under the same rule (unlinked, then linked again)
  and skips logged before the link existed (`sync_links` has no creation time to cut them off). The Jira trigger-filter
  and JQL skips of a linked pair carry its ticket (since JFSHD-122; older entries do not); a skip logged with the Jira
  key alone ("already linked under another integration", manual and migration skips) is not listed.
  `GET /api/audit/admin` (the admin audit log, §40) has no scan budget: it pages `admin_audit_logs` by rowid with exact
  filters, so a query with only a date range, or one that matches nothing, reads the whole table. That is acceptable
  only because the table grows with administrative requests, not with sync activity; a filter that can scan it must
  not be added to the sync log.
- **Why:** with 30 days of linked-record sweeps the log reaches millions of rows; a `LIKE '%…%'` over all of them, or a
  `GROUP BY run_id` of the table, would block every request (and the 4-second dashboard poll) for seconds.
- **Check:** `src/tests/logSearch.test.ts` (index and window modes, budget exhaustion and continuation, cursor paging
  without duplicates, CSV escaping, export filters), `src/tests/dashboardAuditLogs.test.ts` (short page keeps "Load
  older", URL state, export through the API client), `src/tests/linkDetailsApi.test.ts` (a pair's runs: sub-task runs,
  another rule's runs of the ticket left out, runs kept after a key move).

## 28. Rejecting an uncertain creation asserts that no record has its marker

- **Rule:** an operator reject (`POST /api/integrations/:id/creation-intents/reject`, `CreationIntentService.reject`,
  JFSHD-116) is an assertion that the lost create request created nothing. After it, the next sync POSTs again with
  the **same marker** and without a lookup (`createWithRecovery` treats a rejected intent like a definitive provider
  rejection, §7), so a record the lost request did create becomes a duplicate.
- **Rule:** a positive marker search is evidence; an empty one is not proof. The Jira description search depends on
  the search index (new issues appear after a delay) and on what the connection can browse; the Freshworks scan reads
  only tickets updated since five minutes before the intent's `created_at`; anyone may have removed the marker from the
  description. The server therefore searches the target provider first and refuses on **any** match (`409` with
  `found`, so the operator resolves with that record instead) and on **any** incomplete search (`searchIncomplete`:
  the page bound of 10 Freshworks pages, the ~20 s deadline checked before each provider call, a provider error, an
  HTTP 429 or a site that is already rate limited). A bounded scan reports `CreationScanIncompleteError`, never an
  empty result, and returns at its first match, so a later bound or provider error cannot discard a found ticket; the unbounded default of `findFreshCreationMarker` (100 pages, used by creation recovery) is unchanged.
- **Rule:** on Freshdesk the bounded scan lists by creation time (`getUpdatedTickets(since, page, { orderBy:
  'created_at' })`: `order_by=created_at`, `order_type=asc`). The polling order would skip tickets: Freshdesk polling
  lists by `updated_at`, so a ticket updated during the scan moves to the end and shifts every later ticket up one
  place, and one of them lands on a page already read. By creation time an update moves nothing, a new ticket is
  appended, and a ticket that newly matches `updated_since` only repeats one already read (de-duplicated). The default
  scan never asks for this order; it passes only the rule's workspace (§45) and `includeDescription` (next rule).
  Polling asks for `updated_at` and 100 per page, and goes by update time instead of page numbers (§8).
- **Rule:** the scan gets the descriptions with the listing (JFSHD-197). Freshservice lists them; Freshdesk only with
  `include=description` (`includeDescription`), for two more API credits per page. A ticket listed without a description
  is still read by itself: a row that does not show its description is no proof that the ticket lacks the marker. Polling
  and link reconcile do not read descriptions from the listing and do not ask for them.
  - **Why:** without the `include` the scan sent one more request per ticket on Freshdesk (31 for a page of 30), so an
    operator's search ran out of its 20 s and a recovery could pause the site for its rate limit.
  - **Not checked live:** the sandbox accounts were suspended on 2026-12-29. The Freshdesk reference states neither
    whether a listing cuts a long description nor which fields a row lacks; the next two rules guard against both.
- **Rule:** a scan that ends without a match checks that the listing does not cut descriptions. The marker is at the end
  of the description, so a cut would hide it, and the clean scan would let an operator's reject create a duplicate. No
  limit is guessed: a listing that cuts anything cuts the longest description, so the tickets are read by themselves,
  longest listed description first, until one is no longer than its row. That is one read when nothing is cut. The check
  comes last, never between the pages: its read can fail, and a failed read must not discard a marker the listing shows.
  - **Left:** the check compares lengths in characters of the HTML. It can miss a cut that is made by bytes or by the
    length of the text, that appends its own suffix, or that falls exactly on the length of a whole ticket, and a cut
    ticket it reads first can be shortened between the listing and that read.
- **Rule:** a match of the recovery scan (without bounds) is read by itself and returned whole. It becomes the stored
  result of the creation and the pair's baseline, and a mapped field that the listing row lacks would then look like a
  change on the Freshworks side: LAST_WINS would keep the ticket and drop the first Jira change. The operator's scan
  returns the row, because it only names the ticket.
- **Rule:** on Freshservice only a match counts. The scan sends no `order_by` there (the
  reference names none; only polling does, §8), and the listing covers one workspace, the rule's `freshWorkspaceId` or, without one, the primary workspace (§45), while
  a rule may create tickets in another workspace (`workspace_id` is a mappable field, and the operator's scan does not
  read the mapping). A Freshservice scan without a match therefore answers `searchIncomplete` ("Sync Hub reads one
  Freshservice workspace at a time, so a scan without a match is not proof that no ticket has the marker"), so every
  Freshservice reject without a match needs the operator's second confirmation. Listing all workspaces with
  `workspace_id=0` is no way out: an account with one workspace answers it with an empty list (§45).
- **Rule:** only an explicit second decision bypasses an incomplete search: `markerSearchedManually: true`, which the
  dashboard sends only after a second confirmation ("Marker search incomplete", "I searched; reject anyway"). The body
  must also carry `noRecordContainsMarker: true`, the listed `marker` and the listed `createdAt`; a different stored
  marker or `createdAt` answers `409`, so a decision never applies to an intent that was replaced meanwhile (a new
  intent gets a new marker) or to a later attempt of the same intent (a reopened intent keeps its marker but restarts
  `createdAt`). The `RECONCILE` log entry records `markerSearch`
  (`none-found` or `skipped`) and the `actor`.
- **Rule:** the source record's lock (`jira:<connection>:<KEY>` / `fresh:<connection>:<ID>`, the handlers' key for an
  unlinked record) is taken **before** the search and held through it and the write: under it the intent is read and
  checked again, the target searched, and one transaction refuses while a job of the source record is `PROCESSING`
  and rejects only `WHERE marker = ? AND created_at = <the checked one> AND remote_result IS NULL AND rejected = 0`.
  A lock taken only after the search let an attempt start and finish (or recover its result) during the search and
  then be rejected. A sync of the record during the search finds the lock held before its provider read and waits in
  the queue without using an attempt (`RecordBusyError`, §35), and one whose read overlapped the hold starts over
  after it; a migration item retries contention only twice, 5 s apart. The hold is not hard
  bounded: the Freshworks deadline (~20 s) is checked before each call, so a call already running can add its HTTP
  timeout (30 s) and pacing (up to 10 s); the Jira search has no deadline (usually one request).
- **Rule:** the reject deletes the rule's `FAILED` jobs of the source record (otherwise they stay as standalone Inbox
  jobs, §22) and keeps `PENDING` ones. Search failures are reported with fixed reasons (at most an HTTP status), never
  provider text (§25, `logSafety.ts`). An HTTP 429 from the search pauses the site through `applyRateLimit`, as every
  other caller does (§20).
- **Rule:** a reopened intent (`setCreationIntentRejected(..., false)`) restarts `created_at`, so the Inbox in-flight
  window (§22) and the Freshworks scan window of the next lookup start from the new attempt.
- **Why:** before JFSHD-116 an uncertain creation whose request created nothing could only be cleared by editing the
  database; the dashboard offers the decision now, and a one-click reject that trusted an empty search would turn
  every indexing delay into a duplicate record.
- **Known remainders:** a record that lost its marker, or that no search reaches yet, is duplicated by a reject. After
  a database restore (§15) this is likely: an intent the snapshot holds as open may belong to a creation that
  succeeded after the snapshot and whose marker the sync removed from the created record once the link was saved, so
  the search finds nothing. Link reconcile resolves the open intents of the pairs it proves. For the others, resolve
  needs the marker in the record: put the marker shown in the Inbox back into the description of the record it
  created, then resolve with that record (or link the pair once resolved); left open, the intent never creates a
  second record, but the source does not sync; never reject it.
  A ticket deleted or moved to spam during the Freshworks scan, on a page already read, shifts the next ticket onto that
  page, where it is not read, and the listing cannot show it (rare: it needs a deletion within the scan's seconds);
  `created_at` has one-second resolution, so an attempt rejected and reopened within the second of the listed one is
  not told apart from it; legacy
  quarantined intents (whose marker was never sent) can never be found by the search, so the reject of one needs a
  manual check of the provider first. The reject is not held by the maintenance pause (§23): it reads the target
  provider inside the request, and its queued job waits.
- **Check:** `src/tests/creationIntentApi.test.ts` (validation, ordering of the 404/409 answers, a found marker, every
  incomplete-search reason with and without `markerSearchedManually`, Freshservice counting only a match, the 429 pause, lock and `PROCESSING` refusals,
  the lock held during the search, a different or reopened `createdAt`, the conditional update, removed `FAILED` and
  kept `PENDING` jobs, the `RECONCILE` entry), `src/tests/creationRecovery.test.ts` (bounded scan errors and
  `created_at` ordering, the unchanged default, one request per page and one checking read on both products, a cut
  description, a listed marker before any such read, a whole recovered ticket, `created_at` reset on reopen),
  `src/tests/freshClient.test.ts` (the ordering and `include` parameters per product, what polling asks for), `src/tests/dashboardInbox.test.ts`,
  `src/tests/dashboardWriteSafety.test.ts` (confirmations, sequence checks, the second confirmation).

## 29. Error hints read stored classifier text; they never fix anything

- **Rule:** the dashboard's error hints (`errorHint` in `src/web/errorHints.ts`, used by `errorHintFor`/`openErrorHint`
  in `src/web/parts/errorHints.ts`, JFSHD-122) match the text the server stored, which records neither the provider,
  the status code as a field, nor what the request was: the `classifySyncError(...).sanitizedMessage` templates
  (`HTTP 400 Field Validation Error:`, `HTTP 422 Unprocessable Entity:`, `HTTP 401|403 Authentication/Permission
  Denied:` (the prefix `isAuthErrorMessage` reads), `HTTP 429 Rate Limit Exceeded:`), the editmeta skip message of
  `freshToJira.ts` (`Editmeta validation: dropped N field(s) …`) and the two transition messages of
  `jiraTransitions.ts`: the error `No Jira transition to status <status> for <key>` (stored as is, possibly followed by
  ` (stopped at "<status>" after N transition(s))`; since JFSHD-214 an update of a ticket's issue stores it in a `SKIPPED` entry, not as a
  failed job's error, §30; sub-task transitions still fail the run with it) and the `SKIPPED` log entry `Initial status transition to "<status>"
  is not available in the Jira workflow for <key>; …` (`FAILED` before JFSHD-214). The hint matches the text, not the
  level, so all of these give `JIRA_TRANSITION_UNAVAILABLE`. The status-skip entry is written before the run's summary entry, so it is the run headline in Activity logs and the hint shows on the run (on a creation's as before), which opens the Status
  matrix and focuses **Jira transition paths**; its fixed wording says that paths and transition fields apply to the
  Jira issues of Freshworks tickets, not to sub-tasks. Changing one of these templates must update `errorHints.ts` and
  the contract tests in the same change.
- **Rule:** the Inbox's failed-job groups (§22, JFSHD-172) run `errorHint` on a group's cause, which keeps the template
  text the hints match: changing a classifier template, the missing-transition message of `jiraTransitions.ts` or the
  `RecordBusyError` message must update `errorCategoryOf` (`errorCategory.ts`) and `jobCause` (`inboxCause.ts`) and
  `src/tests/inboxCause.test.ts` in the same change.
- **Rule:** a hint is fixed wording; it never repeats provider text (field names, messages, URLs), which the stored
  error may still carry (`GET /api/logs/runs` does not redact URLs, §27), and it never shows a stored configuration
  value such as the `cloudId` (§16, §25).
- **Rule:** a hint's button only opens what an operator would open by hand: `openWizardEdit` and then the stage
  (`openWizardEdit` starts at General, so the stage is set after it), or `openConnectionModal` for the rule's
  connection, then focuses `wizard-resolve-fields`, `wizard-jira-transition-paths` or `connection-jira-api-gateway` on
  `$nextTick` (`wizard-jira-transition-fields` is focusable the same way, `tabindex="-1"`, but no hint uses it yet).
  It sends no write and never a partial `POST /api/integrations` or `PUT /api/connections/:id`; the fix is the operator's whole-rule or
  whole-connection save (§22). A rule that is not loaded (deleted, or a row whose configuration cannot be parsed, §25)
  or a connection that is not loaded opens the Sync rules or Connections tab instead; nothing happens while a
  dialog is open.
- **Rule:** **Bypass mandatory fields** is mentioned only when the rule's Freshworks connection is Freshservice
  (`config.platform`) and the rule has it off: `FreshClient.updateTicket` sends `bypass_mandatory` only on Freshservice,
  so suggesting it for Freshdesk would do nothing. A resolve rejection is matched as HTTP 400 *or* 422 with
  Freshworks' `Validation failed` and a mandatory, required, `business_rules` or `missing_field` text: Freshservice
  rejects a resolve or close with 400 ([Configuration §3.5.1](configuration.md)), a 422 is classified as the same fatal
  validation error, and Jira's own required-field 400 carries no `Validation failed`. Freshworks names the missing field
  and its message often gives only the type (`It should be a/an String`), so the classifier keeps the provider's code
  right after a named field (`cf_x (missing_field): It should be a/an String; Validation failed`) and lists
  `missing_field` and `business_rules` errors first. The provider text is cut at 1000 characters: a long message (a
  dropdown's allowed values) or many fields cut off the trailing `Validation failed` and anything listed after them, so
  `(missing_field)` or `business_rules` on a 400/422 is enough for the hint. The summary stays last on purpose: alert
  deduplication keys on the first 50 characters of the error, which must still name the field.
- **Rule:** a 429 hint says that work resumes on its own (at most 15 minutes, no attempt used, §20); it never suggests
  a retry, which for a creation could look like permission to create again (§7).
- **Why:** before JFSHD-122 an operator saw only the raw text and had to know which wizard stage or connection option
  fixes it. A hint that echoed provider text could leak what the redaction keeps out, and a one-click fix that saved
  part of a rule would skip the editor's validation and overwrite fields another tab changed.
- **Known remainders:** the stored text does not say which provider answered a 401/403 (the error's `connectionId` is
  not persisted), so outside polling items (whose polled side is known) the hint names both and its button opens the
  Jira connection; it does not say whether the ticket of the rejected Freshworks update is, or was being, resolved or closed (§51), so the
  resolve hint starts with "If the ticket is Resolved or Closed, or this update moved it there" and may show for a
  mandatory field of an open ticket. The Freshworks `missing_field` and gateway 401 bodies are inferred, not taken from a live account
  (verify with `npm run test:live:sandbox`). The dashboard's recent activity and health problems
  show no hints. A sub-task transition that is not available fails with the same `No Jira transition to status …`
  text, so the transition hint shows for it too; its wording therefore says that paths do not apply to sub-tasks.
- **Check:** `src/tests/dashboardErrorHints.test.ts` (each code and non-matches, no provider text, the bypass only for
  Freshservice with it off, the Jira advice by `cloudId`, the contract with `classifySyncError` and `redactError`, the
  pinned editmeta template, the pinned transition templates of `jiraTransitions.ts`, `openErrorHint` with no write and
  its fallbacks, the markup on every surface).

## 30. Jira transitions: fields, paths and partial chains

- **Rule:** a Freshworks → Jira status change, a creation's initial status and its post-create resume go through
  `transitionJiraIssue` (`src/services/sync/jiraTransitions.ts`) with the rule's `jiraTransitionFields` and
  `jiraTransitionPaths` (JFSHD-107). When no field row targets the status (or an intermediate status of its path) and
  no path exists for it, the original `JiraClient.transitionIssueToStatus` runs unchanged. Sub-tasks
  (`subtaskSync.ts`) always use the original path.
- **Rule:** never send a field that is not on the selected transition's screen (`expand=transitions.fields`), never
  overwrite a value the issue already has, and never send a text value outside the screen's `allowedValues` (it is
  skipped and named in the update log instead; a JSON object or array is sent as is, unchecked). Of several
  transitions into one status, those with a required, empty screen field that would not be sent are avoided; after a
  step the issue is read again before that check (a step's fields or post-functions may have filled the field).
- **Why:** Jira answers such a request with HTTP 400, which the queue does not retry, so the issue would stay in its
  old status while the ticket moved on.
- **Rule (echo, §1):** after a transition the Jira baseline records the status and its category from the readback
  (`recordJiraWrite(link, integration, {}, undefined, status, observed)`), never the fields sent with it.
- **Why:** a transition field's value comes from the rule, not from Freshworks, so Freshworks does not have it yet.
  When the field is mapped Jira → Freshworks, the next Jira → Freshworks poll copies it once, exactly like a change
  made by a workflow post-function (an assignee set on *Start progress*); after that both sides are stable. Unmapped
  fields are invisible to the sync.
- **Rule (partial chains):** a path makes up to three transitions. An error after at least one (no further
  transition, 400, 5xx, network, 429) is the original error object with `jiraTransitionHops` attached; never wrap it,
  so a 429 keeps its response and connection tag (§20). Before it propagates, `freshToJira.ts` records the reached
  status as the Jira baseline (readback for the category; when the readback fails, the last hop's status with the
  category cleared, §12), saves the link and, on an update, sets `pendingJiraTransition` (except for the unavailable
  error, next rule). The Freshworks snapshot is not advanced (except for that error on an update). On a creation the link keeps `pendingPostCreate` and the post-create resume continues from the reached
  status.
- **Why:** without that record the next Jira → Freshworks poll would see the intermediate status as a Jira edit and
  write it to Freshworks (a resolved ticket back to Pending), and a conflict policy could then block finishing the
  chain.
- **Rule (unavailable transition, JFSHD-214):** a `JiraTransitionUnavailableError` on an **update** (the status block
  or the `pendingJiraTransition` resume) never fails the job: retrying cannot make the workflow offer a transition. The
  other fields are written, the Freshworks baseline advances, and one `SKIPPED` entry starts with the error text
  (`No Jira transition to status <status> for <key>`, plus ` (stopped at …)` for a path) and adds `; the Jira status
  stays "<current>" (Freshworks ticket #<id> status <code>)`. The entry is written after the link save and before the
  run's summary entry, so a run that fails later does not log it and the entry is the run headline in Activity logs.
  The rule covers the Jira issue of a ticket; sub-task transitions (`subtaskSync.ts`) still fail the run (§29). A path that stopped part way with no further transition records the reached status as the
  Jira baseline like a completed move (readback for the category, `refreshMirrors`, so one-way Jira status mirrors get it once) and does not set `pendingJiraTransition`; it records `unsyncedStatus` instead (§50; a creation or post-create resume whose initial status the workflow refuses records it too), which now gives Resync the protection `pendingJiraTransition` gave (before JFSHD-214 a Resync of such a pair ran Freshworks → Jira); any other error after a hop (400,
  5xx, network, 429) keeps the rule above (flag set, the error fails or defers the run). On a **creation** the entry
  `Initial status transition to "<status>" is not available in the Jira workflow for <key>; …` is `SKIPPED`, not
  `FAILED`: the creation succeeded, so the run counts as a success in Activity logs and Run success (§29: the hint
  `JIRA_TRANSITION_UNAVAILABLE` matches both texts, so it shows on the `SKIPPED` update entry too).
- **Why:** the error used to throw before the other fields were written and the job was retried to no end, so one status
  the workflow cannot reach lost every other change of the ticket.
- **Rule:** `pendingJiraTransition` is finished at the start of the next Freshworks → Jira run of the pair, next to the
  post-create resume: before the conflict policy (`JIRA_WINS`, a newer Jira edit under `LAST_WINS`) and despite an
  unchanged checksum, into the status the ticket maps to now (a ticket moved meanwhile wins); the status block of the
  same run does not transition again, and a run whose field updates the policy suppresses still logs the transition.
  Without a mapped status, when creation recovery preserves the Jira status, or when the issue is no longer in the
  reached status (someone moved it), the flag is only cleared. The flag holds the Jira status the path was moving to:
  after such a move, while the ticket still maps to it, a `LAST_WINS` run that is not a manual push does not move the
  issue back even when a newer, unrelated Freshworks edit lets it update Jira (the later Jira move wins); a ticket
  status changed since counts as a Freshworks status change (the Freshworks snapshot still holds the status from before
  the path), and `FRESH_WINS` writes the Freshworks status.
- **Rule:** while `pendingJiraTransition` or `pendingPostCreate` is set, or `unsyncedStatus` holds the Jira status (§50), nothing copies the reached (intermediate)
  status to Freshworks: Jira → Freshworks writes the status (Status matrix, or a field mapping from the Jira status to `status` or a custom field) only when it
  changed since the recorded reached status (a forced run or a mapping change alone does not; a full sync of a link without
  a Jira baseline does not write it at all, since no change since the hold can be shown), and such a real Jira
  change clears `pendingJiraTransition`, so the resume never sends the copied status back as an echo. A rule that no
  longer syncs Freshworks → Jira drops the flag on its next Jira → Freshworks run. `SyncEngine.resyncLink` (rule
  Resync) then runs Freshworks → Jira like a scheduled check (`RESYNC_CHECKS`: nothing forced, the conflict policy
  applies), so it finishes the pending status without overwriting a newer Jira edit.
- **Why:** the first hop makes Jira the newer side, so a `LAST_WINS` resync or a forced Jira push would otherwise revert
  the ticket to the intermediate status and lose the Freshworks change the chain was writing. It is in `pendingWork` (the pair stays in the active sweep group, §12), `linkPendingText`, and
  `linkPushOptions` hides the push from Jira while it is set (§13).
- **Rule (creation baseline, JFSHD-217):** a Freshworks → Jira creation reads the new issue back right after its first link
  save, before any step that can fail (description images, the initial transition), and records what Jira gave it (default
  status, priority, default assignee, mapped status fields) as the Jira baseline through `buildJiraSnapshot`. The read is
  made only when such a step follows (an initial status to apply or description images). A new step that can end the
  creation run early must come after it, and a later save of the same run must keep that baseline: also when its own
  readback failed, and instead of a later readback that may already hold a Jira user's change.
- **Rule:** a baseline without a status (that readback failed, or an earlier version saved the link) is no Jira change.
  `completeJiraBaseline` fills it with what the issue has now (the status with its mapped fields, and a priority or assignee
  the creation did not write), and nothing of that is copied: in Jira → Freshworks while the status is held
  (`pendingPostCreate`, or `unsyncedStatus` of the Freshworks side, §50), in Freshworks → Jira before the description repair
  and the post-create resume.
- **Rule:** a real Jira move during the hold is copied once and then clears `pendingPostCreate` too, but only when a
  status was written to the ticket: a move without a status row leaves the initial status to the resume, as when no
  Jira → Freshworks run came in between.
- **Rule:** the post-create resume records the status it applied with `recordJiraWrite` (with `refreshMirrors`), like any
  other transition, so field mappings that read the Jira status get their baseline too.
- **Why:** the first link save had no status, priority or assignee, so a Jira → Freshworks run before the retry took the
  workflow's default status for a Jira change: a ticket created as Closed became Open, and the retry then moved the issue
  to To Do. A default assignee was assigned to the ticket the same way. A copied move whose code maps back to another Jira
  status (In Review → `3` → In Progress) was undone by the resume, and a resume that left the mapped status fields behind
  let the next run write Done → `4` over a Closed ticket.
- **Rule:** the three new rule settings are not part of `mappingSignatures`, so editing them re-sends nothing.
  `freshClosedStatuses` changes only the closed sweep classification (§12), never `closesFreshTicket` or the resolve
  fields. External import (`POST /api/integrations/import/external`) saves `jiraTransitionFields`,
  `jiraTransitionPaths` and `freshClosedStatuses` empty, like `freshResolveFields`, also when it replaces a rule; a
  Sync Hub export imported into an older build loses them (its schema strips unknown keys).
- **Known remainders:**
  - A crash between two steps of a path, before the reached status is recorded, leaves no record: the next Jira →
    Freshworks poll may copy the intermediate status to Freshworks once, and the chain is not marked pending.
  - An initial transition that Jira applied but whose answer was lost (a timeout) looks like a Jira user's move: a Jira →
    Freshworks run before the retry copies its mapping once (Closed becomes Resolved with a `Done` ⟷ `4` row).
  - A post-create resume that runs before a Jira user's move was copied applies the initial status over that move.
  - A Jira user's move made before a missing baseline was completed (the creation's readback failed) becomes that baseline:
    it is not copied, and a pending initial status is applied over it.
  - A creation whose description images failed and whose ticket has a code without a Jira status (`6`) ends without the
    `unsyncedStatus` marker of §50, so a forced Resync choosing Jira writes over that code.
  - On a rule without status rows, a ticket in such a code has neither a pending status nor that marker: when the
    creation's only readback fails, the next Jira → Freshworks run still writes Jira's default status over the code.
  - Only the account of a default assignee and the name of a default priority are recorded. A field mapping that reads
    another property of them (`assignee.displayName`), or any of them after a failed readback, copies it to the ticket once.
  - Fields skipped or not allowed on a creation's initial transition are not logged; only the update path names them
    in its `UPDATE_ISSUE` entry.
  - The rule preview shows only the target status (§10), and the transition error hint also matches sub-task errors
    (§29).
  - `pendingJiraTransition` has no timestamp, so the Inbox does not list it (§12). A rule switched to `JIRA_TO_FRESH`
    keeps a set flag (the pair stays active and offers no push from Jira) until its next Jira → Freshworks run drops it;
    that run does not copy the intermediate status unless Jira changed or the run is forced.
- **Check:** `src/tests/jiraTransitionFields.test.ts` (value shaping per schema, JSON, `{{freshId}}`, ADF, allowed
  values; skipped and filled fields; the legacy path untouched; selection among several transitions; paths: furthest
  reachable intermediate status, no transition-name match, at most `via.length + 1` steps, the error text; the original
  error object with its hops; 400 and 429 on the second step recording the reached status with no Freshworks write
  after it and the resume finishing the chain, also under `LAST_WINS` after a post-function changed the assignee and
  for a ticket moved meanwhile; a rule resync (finishing the chain, forcing nothing else, not overriding a Jira move) and a forced Jira → Freshworks
  run during an unfinished chain, also with the status mapped by a field mapping and for a creation; a rule switched to
  Jira → Freshworks; a Jira
  user moving the issue meanwhile (copied once, never resumed over); creation paths with the category of the finished
  status; the one-time copy of a transition-written mapped field and no echo
  after it; the update log), `src/tests/pendingInitialStatus.test.ts` (a failed initial transition: both orders of the
  Jira → Freshworks run and the retry, a failed first or last readback, a real Jira move, default assignee and priority,
  field-mapped statuses, description images),
  `src/tests/jiraClient.test.ts` (`expand` and the transition body),
  `src/tests/dashboardErrorHints.test.ts` (the hint and its pinned templates), and for the unavailable transition of an
  update and the `SKIPPED` creation entry `src/tests/unmappedStatusSkip.test.ts` (update cases), `src/tests/jiraTransitionFields.test.ts` and `src/tests/postCreateResume.test.ts`.

## 31. One-way mappings claim only their own field pair

- **Rule:** summary/subject, description, status, priority and assignee/responder sync without a field mapping (the
  status and priority matrices, user mappings). `findPreferredFieldMapping` (`fieldMappers.ts`) decides which mapping
  owns such a destination in a direction: an active mapping of that direction (or bidirectional), else one of that
  direction whose `syncOnCreate`/`syncOnUpdate` is off or whose condition the record does not meet (§57; it owns the
  destination and writes nothing), else an
  opposite-direction mapping **of the same default pair** (`isDefaultFieldPair`: `summary`/`title` ↔ `subject`/`title`,
  `description` ↔ `description`, `status` ↔ `status`, `priority` ↔ `priority`, `assignee` ↔ `responder_id`, Freshworks
  names through `classifyFreshField`). `hasExplicitFreshStandardMapping` (`ruleMapping.ts`) uses the same lookup for the
  Freshworks status, priority and responder. A property path of the Jira status, priority or assignee (`status.name`,
  `fields.priority.name`, `assignee.accountId`) is that field everywhere a mapping's Jira field is matched
  (`jiraTargetField` in `fieldMappers.ts`: the pair check, the Freshworks → Jira lookups and
  `mapCustomFieldsFreshToJira`, which writes it as the status, priority or assignee; `jiraTarget` in
  `wizardWarnings.ts`). Until JFSHD-144 such a mapping claimed nothing, and one writing Freshworks → Jira was sent as a
  field named `status.name`, which the edit screen check dropped. When several active mappings write one Jira field
  (`status` and `status.name`), `mapCustomFieldsFreshToJira` takes the value of the first, the one
  `findPreferredFieldMapping` gives the change detection; taking the last one's let a change of one source move the
  issue to the other's value. An empty source of a mapping into the status moves nothing (`jiraMappedStatus` returns
  undefined), so the other fields of the update still sync.
- **Why:** until JFSHD-107 any opposite-direction mapping touching the destination claimed it. A Jira → Freshworks
  mirror of the Jira status into a Freshworks custom field stopped every Freshworks status change from reaching Jira
  (no initial transition, no updates); a mirror of the summary made every Freshworks → Jira creation fail with
  "summary is required"; a description mirror created issues with an empty description; the same held for priority
  and assignee, and in the other direction for subject, description, status, priority and responder mirrors into Jira
  custom fields. A same-pair one-way mapping (`summary` → `subject`, Jira → Freshworks only) still means "do not write
  this pair the other way", which the tests below keep.
- **Rule (the first row owns a Freshworks field, JFSHD-220):** when several active mappings of a direction write one
  Freshworks field, `mapCustomFieldsJiraToFresh` takes the value of the first, also when it has no value to write or its
  Jira user has no agent, as `mapCustomFieldsFreshToJira` does for a Jira field. That is the row
  `findPreferredFieldMapping` gives the change detection and `jiraDescriptionDoc` the embedded files. A row is active by
  its direction, its `syncOnCreate`/`syncOnUpdate` and its condition (§57), so create and update, and two records, can have
  different owners.
  `freshTargetField` (`fieldMapping.ts`) is the one name of a Freshworks field (`subject` and `title`, `cf_x` and
  `custom_fields.cf_x`; `custom_fields.status` is not `status`); the mapper, the handler's custom-field lookups and the
  rule editor warning use it.
- **Why:** the last row gave the value while the first decided when it was sent, so an edit of the last row's Jira field
  was never sent, and a description could take its text from one field and its embedded files from another.
- **Known remainder:** mapping signatures are kept per spelling. When a row that was already in the rule under another
  spelling of the field (`title` next to `subject`) becomes the owner, or an unused row spelled differently from the owner is
  removed, existing pairs are not re-sent; the next change of the owner's Jira field does it (seen live 2026-12-23). A
  Resync does it only when it runs from Jira (`resyncLink`: a Jira → Freshworks rule, `JIRA_WINS`, or `LAST_WINS` with the
  newer issue). From Freshworks it copies the ticket's old text into the Jira field of a bidirectional first row, so never
  recommend it for this.
- **Check:** `src/tests/competingFieldRows.test.ts` (both row orders, create-only and update-only rows, embedded files,
  an upgraded pair, rule preview), `src/tests/traceMapping.test.ts` (the skip line).
- **Rule (mirrors catch up, JFSHD-144):** the handlers' own field writes record their baseline with `refreshMirrors`
  (`recordFreshWrite` after the Jira → Freshworks field update; `recordJiraWrite` after the Freshworks → Jira status
  transition, the finished transition chain and the field update). `mirrorsToRefresh` (`linkSnapshots.ts`) then leaves
  the old baseline to each one-way mapping of the other direction that reads a written field, so the next run in its
  direction sees a change and copies the value once. Left out, so they record the written value as before: a mapping
  whose source field a mapping of the write's direction (or a bidirectional one) writes, compared by root (Jira without
  `fields.` and sub-path, Freshworks through `classifyFreshField`, `title` as `summary`/`subject`); a mapping into a
  field the write's direction syncs by default (Freshworks subject, description, status, priority, responder; Jira
  summary, description, status, priority, assignee); and a Freshworks → Jira mapping reading the Freshworks `title`,
  which no ticket field holds, so only its recorded value makes the next run copy the subject. Every other caller
  records every mapping: `recordReachedJiraStatus` (§30: an intermediate status is held back), `writeLinkArtifacts` (it
  records a baseline only for a manual link, which copies nothing, §1) and the image embedding of
  `descriptionImageSync.ts`.
- **Why:** the baseline is kept per field, so recording the written value for every mapping on it also covered a mirror
  whose own field was never written: Jira → Freshworks `status` → `cf_jira_status` kept "To Do" after a Freshworks
  status change moved the issue to "In Progress", until the next Jira status change. The same held for priority,
  assignee and ticket-id mirrors, and the other way round. The first two exclusions keep it echo-free (§1): only a field
  written without a mapping (default sync, ID field, transition or resolve fields) leaves a mirror behind, and the
  refresh is a mapping's write, so it never starts another (a Freshworks `title` source aside, see below). Skipping by
  direction alone made one-way pairs and cycles whose fields are spelled differently (`customfield_1` /
  `fields.customfield_1`, `cf_y` / `custom_fields.cf_y`, `title` / `subject`) ping-pong or overwrite the user's value
  when their value mappings are not inverses, and made a one-way mapping into a default-synced field write back over
  the value the default sync had just brought from it (a Jira → Freshworks `status` → `priority` over the priority the
  user set in Freshworks).
- **Rule (`LAST_WINS`):** both conflict checks compare the custom-field values only of mappings that are not one-way the
  other way (`extractJiraCustomFields` / `extractFreshCustomFields` over those mappings); system fields as before.
- **Why:** a mirror's baseline is behind on purpose until its refresh. Read as a target edit, it held back a legitimate
  update: an edit made while our write was in flight, the retry of a run whose transition succeeded and whose field
  update failed, a comment on the target before the refresh. The sync never overwrites such a field the other way
  (transition and resolve fields fill only empty ones; the ID fields are linking artifacts).
- **Known remainders:**
  - A mirror whose source field a mapping of the other direction (or a bidirectional one) writes, such as a
    bidirectional `status` ↔ `status` mapping or a Freshworks → Jira mapping into `customfield_1` next to a Jira →
    Freshworks mirror of that field, still catches up only with the next real change of the field; so does a mirror of
    a refreshed mirror, and a mirror that shares its exact field name with a mapping left out (baselines are kept per
    field name).
  - A mirror into a field the other side syncs by default (Jira → Freshworks `status` → Freshworks `priority`) is not
    refreshed: the written value may have come from that field, and a refresh could overwrite what the user set there.
  - New pairs: creation baselines (`buildJiraSnapshot` in `freshToJira.ts`, the created ticket's snapshot in
    `jiraToFresh.ts`) cover every mapping, so a mirror of a value the creation set (the Jira field that receives the
    Freshworks ticket ID included) fills only with the next real change or a rule Resync from that side. A manually
    linked pair never fills a mirror of its ID fields.
  - A transition chain that stops part way records the reached status for every mapping (§30). When the hold then ends
    without a further move (the ticket now maps to the reached status or to no Jira status, or creation recovery keeps
    the Jira status), a status mirror keeps its value from before the chain until the next Jira status change.
  - A Freshworks → Jira mapping that reads the Freshworks `title` compares no ticket value (`extractFreshCustomFields`
    reads `ticket.title`, which tickets lack): it copies the subject after every Jira → Freshworks subject write, also
    one a mapping made (a one-way pair through it writes back once, over the user's value when the value mappings are
    not inverses), and never after a subject edit in Freshworks. The same holds without this change.
  - A mirror of the Freshworks description is not refreshed when the same Jira → Freshworks run embeds Jira images in
    the description (that write records every mapping).
  - A one-way mapping into a default-synced field (Jira → Freshworks `customfield_9` → Freshworks `status`) does not
    move the field the default sync writes the other way (the Jira status): `recordFreshWrite` records the status
    itself.
  - The refresh needs a field-syncing run in the mirror's direction, like any other change: none under `FRESH_WINS`
    (Jira → Freshworks mirrors) or `JIRA_WINS` (Freshworks → Jira mirrors) on linked pairs, and none in a one-way rule.
- **Check:** `src/tests/oneWayMappingClaims.test.ts` (the lookup, both directions, create and linked updates, mirrors
  synced and same pairs claimed; mirrors refreshed once both ways with no echo, also beside a mirror into a standard
  field; the `LAST_WINS` retry and in-flight edits; one-way pairs and cycles spelled alike, differently or through the
  `title` alias as a target writing once; property paths of the status, priority and assignee claiming and writing as
  those fields; an empty status source; two mappings into the status; a `title` source still copied; no write-back into
  a default-synced field; the ticket-id field; every conflict policy settling; which baselines a write leaves behind),
  `src/tests/jiraTransitionFields.test.ts` (a status mirror held during an unfinished chain and refreshed after it),
  `src/tests/manualLinkEngine.test.ts` (ID-field mirrors untouched by a manual link),
  `src/tests/jiraSystemMappings.test.ts`, `src/tests/forwardCreationControls.test.ts`,
  `src/tests/fieldMappingEdgeCases.test.ts`.

## 32. Rule editor warnings mirror runtime rules

- **Rule:** the rule editor's pre-save warnings come from one pure function, `collectWizardWarnings`
  (`src/web/wizardWarnings.ts`, JFSHD-120), shown at the top of the Features, Statuses, Priorities and Fields stages
  (the last three in their Table view, §55) and in the summary behind the footer's counter (JFSHD-174). They only inform: Save is never blocked or confirmed. Each check restates a runtime rule, so a change to
  that rule updates the module in the same change:
  - **Field types** (§9, `shapeJiraFieldValue` in `jiraFieldShaping.ts`): a mapping that writes Freshworks → Jira (rule
    and mapping not Jira → Freshworks only, not off on both create and update) into a Jira field the engine writes only in
    part: a cascading select (only the parent option is written) and, for a rule without user mappings, a user picker
    (only a value that already is a Jira account id can be written). Single and multi selects, paragraphs and user
    pickers with user mappings are shaped and not warned. User mappings count as the save sends them
    (`userSyncPayload`): a pair left blank in the editor is none. Targets the engine writes by its own rules (summary,
    description, priority, assignee, status, key) and fields without a known schema are not checked. When the engine
    starts writing a type in full, remove it from `partlyWrittenKind`.
  - **Required create fields** (`buildFreshToJiraCreateInput` in `ruleMapping.ts`, the create call of `freshToJira.ts`,
    `JiraClient.createIssue`): fields of `GET /api/jira/createmeta` that are `required` without `hasDefaultValue` and
    that a Freshworks → Jira create leaves empty. `FILLED_ON_CREATE` lists what the create always sends or Jira handles
    (project, issue type, summary, description with its marker, priority, reporter, status); the rule's
    `jiraCustomFieldForTicketId` and every mapping that writes the field on create also fill it. A parent is never sent
    (only subtask sync sets one), so a sub-task issue type whose screen requires it gets its own warning. The assignee
    counts only with user mappings or a fallback account (`resolveFreshAgentToJiraUser` ignores `autoMapByEmail`) and no
    mapping that owns the assignee (`findPreferredFieldMapping`: one into it that is not Jira → Freshworks, even off on
    create, or the pair assignee ⟷ `responder_id` in any direction, which replaces the user mappings), and
    `issueLinking.jiraCustomFieldForFreshLink` does not count (nothing writes it). A field that only rows with a condition
    fill (`possibleWriters`, §57) has its own text: the create fails for a ticket that meets none of them.
  - **Field rows into one Freshworks field** (`mapCustomFieldsJiraToFresh`, the first active row wins, §31, JFSHD-220): a
    Jira → Freshworks row is reported when an earlier active row without a condition (§57) writes the same
    `freshTargetField`, on create and on update separately (the message names the event when only one is affected). It is shown for a rule that is not
    Freshworks → Jira only, at the row that is not used. Any of the rows can decide what
    Freshworks → Jira writes, a used one too: a one-way row of a default pair (`summary` → `subject`) claims it, and a row
    that is off still owns its field (§31). So in a rule that syncs both ways the message never advises removing a row: an
    unused one-way row is turned off, and an unused two-way row can stay, because it still runs Freshworks → Jira and a
    changed direction is a mapping edit that re-sends both ways. Dropping a row that syncs on update and is spelled like
    the used one changes `mappingSignatures`, so the pair gets the used value again, over an agent's edit too (unless
    Freshworks wins the conflict), and the message says so. Check: the last two tests of `oneWayMappingClaims.test.ts`.
    Freshworks → Jira rows into one Jira field follow the same runtime rule and are not reported.
  - **Conditional rows into the status, priority or assignee / responder** (§57): reported per direction when every row that
    can write the field has a condition. A record that meets none of them gets no value, and the matrix or the user
    mappings stay off for it, because the row still owns the field.
  - **Status and priority rows** (`statusPriorityRules.ts`, the first matching row wins): a row is reported only when
    every direction it takes part in that the rule syncs is shadowed by an earlier row (same Jira name for Jira →
    Freshworks, same `Number(code)` for Freshworks → Jira). Several Jira names for one Freshworks code is intended
    (auto-map emits it) and must not warn; the creation default row is never shadowed Jira → Freshworks.
  - **Creation status** (`resolveJiraStatusToFresh`): without an `isCreationDefault` row usable Jira → Freshworks a new
    ticket gets the code of the first Jira → Freshworks row for its Jira status, else the keyword fallback
    (progress/doing/review 3, done/resolved/closed 4, else 2); with several such rows only the first is used. A field
    mapping that owns the Freshworks `status` (`resolveJiraToFreshValues`: one into it that is not Freshworks → Jira, or
    the pair status ⟷ status in any direction) replaces the status rows on create, so then neither this note nor the
    creation-default exemption of the row check applies.
  - **Freshworks statuses without a row** (`resolveFreshStatusToJira` in `statusPriorityMapping.ts`, called by
    `resolveFreshToJiraValues` in `ruleMapping.ts` only when `systemMapping('status')` finds no mapping): one warning
    that lists the statuses of the Freshworks connection that have no row with `Number(freshStatus)` equal to it in a
    direction other than Jira → Freshworks. Since JFSHD-214 an update leaves such a ticket status unchanged once the rule
    has any Freshworks → Jira row (`hasStatusRowsFor`, `statusPriorityRules.ts`), so then 2–5 are listed too; without such rows only codes outside
    2–5 are listed, because the engine's To Do / In Progress / Done fallback still covers 2–5. It is not shown for a
    Jira → Freshworks rule, when a field mapping owns the Jira status (one into it that is not Jira → Freshworks, or the
    pair status ⟷ status in any direction), or while the connection's statuses are not loaded. A fallback added to the
    engine for another code (Freshdesk's built-in 6 and 7, for example) must narrow this check in the same change.
  - **Jira statuses without a row** (`resolveJiraStatusToFresh`, `resolveJiraToFreshValues` in `ruleMapping.ts`, JFSHD-214):
    one warning that lists the Jira statuses of the rule's issue type that have no row usable Jira → Freshworks (the
    message says a linked issue moving into them leaves the Freshworks status unchanged; new tickets still get the
    creation default or a keyword status). It is shown only when the rule has Jira → Freshworks status rows, is not
    Freshworks → Jira only, no field mapping owns the Freshworks status (as for the creation-status note), and the
    issue type's statuses are loaded. A rule without such rows keeps the keyword guess and gets no warning. The two
    status-without-a-row warnings and the runtime rule (`hasStatusRowsFor` in `statusPriorityRules.ts`, §50) change together.
    The Freshworks warning reads "… leave the Jira status unchanged when a linked ticket moves into them: …" when the
    rule has Freshworks → Jira rows, and adds " (a Jira issue created from a ticket in 2–5 still gets To Do, In Progress or
    Done)" when 2–5 are listed, because only an update leaves 2–5 alone.
  - **Dates without a time zone** (`shapeDate`, `startFreshDatesAtLocalMidnight`, JFSHD-206, §9): one warning that lists the
    mappings that run (not against the rule direction) between a Jira field of schema `date` and a Freshservice date field with `date_only: false`,
    while the Freshworks connection has no `dateTimezone`. Freshworks system fields that hold a time (`due_by`) are not
    listed. Nothing is shown while the connection or its fields are not loaded.
  - **Labels ⟷ tags filter** (`isLabelTagMapping` in `labelTagMerge.ts`, JFSHD-110, §36): a filter that is on (`ALLOW`
    or `DENY`) while no field mapping, in any direction, pairs Jira `labels` or `fields.labels` with Freshworks `tags`;
    the filter then has no effect. The module keeps its own copy of the predicate, so a change to `isLabelTagMapping`
    updates it in the same change.
  - **Numeric ids and codes** (`normalizeFreshPayload` in `freshPayload.ts`, `applyValueMapping` in
    `fieldMappers.ts`): a mapping of a `freshIdField` (`group_id`, `department_id`, `company_id`, `product_id`, `status`, `priority`,
    `source`, `urgency`, `impact`; JFSHD-198) that has no option rows (unless the Jira field is a number), or a row whose Freshworks side has
    no id. The Freshworks side is `to`, unless only `from` has the `Name (ID: 12)` form: `applyValueMapping` does not read
    a bare number in `from` as an id (it is a Jira value). `freshIdOf` reads an id as `normalizeFreshPayload` does: `12`
    or `Name (ID: 12)`, a positive safe integer. Jira → Freshworks such a value fails the sync; in a mapping that only
    reads Freshworks → Jira the row never matches and Jira gets the number: a select without such an option is left
    out of the write, a status transition fails (`No Jira transition to status 3`), and a priority is set by that number
    as a Jira priority id. Rows that all lack a Freshworks value count as no rows there. Whenever Freshworks → Jira runs,
    a row without a Jira value is reported, because it clears the Jira field; not for the Jira status, which it leaves
    unchanged. Only for Jira → Freshworks: a default or fallback value (one the engine can reach) is reported when it has no
    id and no row maps it, when it is `''` for a field that is not an `_id`, and when it has the `Name (ID: 3)` form but a
    row with that name or number as its Jira value takes it; a row with an empty Freshworks side is reported as
    clearing an `_id` field (`normalizeFreshPayload` sends `null` for `''`) and as failing for the other fields (`''`
    is rejected). Spaces are rejected for every field; the field settings save them as `''`.
  - **Fields the product lacks** (`classifyFreshField` in `fieldMapping.ts`, §43, JFSHD-201): a mapping, or a "Fields on
    resolve / close" row, whose Freshworks field classifies as a standard key (`kind === 'standard'`; `custom_fields.x` and
    `cf_x` never count) that the connection's product lacks (`FRESHSERVICE_ONLY_FIELD_IDS` on Freshdesk,
    `FRESHDESK_ONLY_FIELD_IDS` on Freshservice in `catalogues.ts`). A mapping that writes to Freshworks gets "the provider
    refuses the whole write", one that only reads Freshworks → Jira gets "never reads a value"; a mapping off on both create
    and update, or against the rule direction, is skipped. A resolve row is checked only when the rule is not Freshworks →
    Jira (resolve fields are sent only Jira → Freshworks) and is shown on the Statuses stage. Freshservice also gets a
    warning for `workspace_id` written on update (the provider refuses a changed workspace). A numeric-id field the
    product lacks (`urgency` or `department_id` on Freshdesk, `product_id` on Freshservice) gets only this warning, not
    the option-row ones above. Nothing is shown while the connection's platform is unknown. The module imports
    `classifyFreshField` instead of copying it.
- **Rule (a warning names its element):** the summary has no checks or texts of its own: `collectWizardWarnings` returns
  `subject`, `summary` and `focusId` next to the full `message`, from the same row index. `focusId` is an `id` in
  `public/index.html` inside the warning's stage that can take the focus: a control, or a row or group with
  `tabindex="-1"` (`wizard-status-row-N`, `wizard-priority-row-N`, `wizard-field-row-N`, `wizard-resolve-field-N`,
  `wizard-label-tag-filter-mode`, `wizard-status-mappings`, `wizard-field-mappings`). A new warning sets all three, and a
  row whose markup moves keeps its id. `openWizardWarning` closes the popover before it focuses, because closing gives
  the focus back to the counter, and never loads, edits or saves.
  It focuses in an animation frame after `$nextTick`: Alpine's `x-show` opens the stage in one, and on a busy machine
  `$nextTick` alone ran first, so the focus was lost on an element still hidden.
  - **Why:** the ids are positions, so a warning kept from before a row was removed or moved would lead to another row; the
    list is computed again from the form on every change instead of being stored.
  - **Check:** `src/tests/dashboardWarningSummary.test.ts` (every kind of warning, its id in the markup of its stage, rows
    removed and swapped), and the summary step of `src/tests/browser/dashboardSmoke.test.ts` (keyboard, mouse, 390 px).
- **Rule (a check that did not run is not a pass):** every warning carries the `check` that found it, and
  `applicableWizardChecks` in the same module names the checks that apply to a rule, by the predicates
  `collectWizardWarnings` uses itself (`runs`, `typedTarget`, `ownsFreshStatus`, `ownsJiraStatus`, `usableStatusRows`),
  never by a copy (JFSHD-182). `wizardChecks` (`parts/wizard/checks.ts`) gives each one a state, and only "every check
  that applies passed" is shown as a pass. An empty list from a provider (no create screen fields, no ticket fields, no
  statuses of the issue type) is unavailable, not passed: Freshworks field reads answer 403 with an empty list, and Jira
  can return a create screen without fields to a user who may not create issues. A new check gets an id, a title, its
  condition in `applicableWizardChecks` and what it needs in `wizardCheckBlocker`. `wizardWarnings` leaves out the
  warnings of a check that has not run for the form as it is, because `jiraFields` of the project before stays in memory
  for the pickers.
- **Rule (metadata answers belong to their parameters):** the project details, the create screen and the Freshworks lists
  are requested only through `requestWizardMetadata`, which records the outcome in `wizardRequests` under the connection,
  project, issue type or workspace it was sent for. An answer counts while the form still asks for that key, whichever
  request brought it; only the latest request records a failure or ends `loading`. A failure after a success keeps the
  lists. Code that empties these lists sets the request back to `IDLE_REQUEST` in the same place, or the check would
  read an empty list as "returned nothing". `retryWizardRequest` sends one request, never while it runs or before
  `retryAt`, and never touches the form; project details that arrive also load the create screen that waited for them.
  The counter's text stays the same while a Retry runs (`wizardRetrying` turns its icon into a spinner): a longer text
  can wrap the footer, and the summary then moves away under the second click of a double click, which edits the form.
  - **Check:** `src/tests/dashboardWizardChecks.test.ts`, and the retry step of `src/tests/browser/dashboardSmoke.test.ts`.
- **Rule (form field names are not ticket keys):** the Freshworks form field catalogue names some built-in fields
  differently from the ticket (`group` → `group_id`, `department`, `agent`, `requester`, `ticket_type`, `company`,
  `product`). The editor turns them into ticket keys with `freshTicketKey` (`src/web/parts/wizard/catalogues.ts`) for
  the field picker and the trigger filters, and corrects the rows of an opened rule when the fields load (an unsaved
  change the operator is told about). It never renames a field the server marks `custom`, and the server never renames
  a stored or posted mapping: Freshservice custom fields have no `cf_` prefix, so `product` can be a custom field, and
  only the catalogue tells them apart.
  - **Why:** a mapping saved with `group` was sent as `custom_fields.group`, so every Jira → Freshworks create or
    update failed with HTTP 400 (`invalid_field`); Freshworks → Jira the ticket has no such key, so the empty fallback
    was written to Jira whatever the ticket's group was.
  - **Known remainder:** a rule created through the API or a configuration file with a form field name fails until it is
    corrected there or opened and saved in the editor.
- **Rule (option rows hold the number):** a value of a `freshIdField` is offered as `Name (ID: 12)`; a row that holds only
  a name gets the id when exactly one entry has that name, never by guessing between two. Groups, departments and
  companies come from their own lists; the codes of `status`, `priority`, `urgency`, `impact`, `source` and `product` come from the form
  field's choices (`freshFieldOptions` in `autoMapping.ts`). Their shape, read from both sandboxes on 2026-12-16:
  Freshservice `[{ "id": 3, "value": "High" }]`, Freshdesk `{ "Email": 1 }` (label to code) and, for `status` only,
  `{ "2": ["Open", "Open"] }` (code to agent and customer label). The first row that matches a Jira value wins, and `applyValueMapping` also matches it against the name in `Name (ID: 12)`: with
  `Network → Infrastructure (ID: 12)` above `Infrastructure → Platform (ID: 13)`, the Jira value `Infrastructure` would
  go to 12. The id in the parentheses matches as well, and Freshworks → Jira the id a ticket holds matches a row's Jira
  value. Codes are small, so this happens whenever the Jira options are numbers: with `1 → High (ID: 3)` above
  `3 → Low (ID: 1)`, the Jira value `3` would go to High and the code `1` would return as `1`, with no error.
  `completeFreshIds` (`mappings.ts`) writes the bare number in such an earlier row, which matches only its own value. A
  rule built outside the editor must do the same.
  - **Why:** an option saved as `High` failed every Jira → Freshworks write that used it, with the whole create or update
    of the record, and Freshworks → Jira passed on `3`, not `High`.
  - **Known remainders:** responder and requester values get no id help or warning. The rule preview compares the
    mapped value as written in the row, so it lists `High (ID: 3)` as a change of a ticket that already holds `3`. A Jira
    option id in `from` (`P1 (ID: 10257)`) is read as the Freshworks id when `to` has none, and such a row gets no
    collision handling: use the plain option name for these fields.
  - **Check:** `src/tests/dashboardWizardAdvanced.test.ts` (options with codes, names completed, every assignment of
    codes 1-3 to Jira options `1`-`3` in both directions), `src/tests/dashboardWizardDraft.test.ts` (warnings),
    `src/tests/standardFields.test.ts` (the engine, both directions per field), `src/tests/oneWayMappingClaims.test.ts`
    (status and priority rows with codes on a linked pair, no echo), `src/tests/autoMapping.test.ts` (choice
    shapes).
- **Why:** a warning that disagrees with the engine is worse than none. A missing one lets a rule fail every Freshworks
  → Jira create or update with HTTP 400; a wrong one teaches operators to ignore the list or to "fix" a correct
  many-to-one status matrix.
- **Known remainders:** priority always counts as filled on create, although a Jira → Freshworks only priority mapping
  (or one off on create) takes it over and the create then sends none. Agents, groups and
  priorities that could not be read are no check: no warning depends on them.
- **Check:** `src/tests/dashboardWizardDraft.test.ts` (unit cases for each check, including several Jira statuses for
  one code not warning; the create screen loaded once per key, late answers dropped; warnings never block or confirm the
  save). Re-read the module against `fieldMappers.ts`, `ruleMapping.ts`, `freshToJira.ts`,
  `statusPriorityMapping.ts` and `statusPriorityRules.ts` whenever one of them changes.

## 33. Metadata catalogues are paged, capped and say when they are cut

- **Rule:** catalogues that fill the rule editor's pickers are read page by page, never as one default page:
  `FreshClient.getAgents`, `getDepartments`, `getGroups`, `getCompanies` and `getWorkspaces` page with `page`/`per_page=100` while the `Link` header
  names a next page (Freshworks sets it only when there is one) or the page was full, until an empty page, up to 50
  pages; following `Link` keeps an endpoint that caps `per_page` below 100 from ending the read after its first page; `JiraClient.getAllProjects` reads `/rest/api/3/project/search` by `startAt`, advancing by the
  number of projects Jira returned (it may return fewer than `maxResults`), until `isLast`, an empty page or `total`, up
  to 100 pages. A 404/405 on the *first* `/project/search` page (Jira Data Center) falls back to the unpaged
  `/rest/api/3/project`; any later failure propagates. Each returns `{ items, truncated }`.
- **Why:** Freshworks returns 30 records per page by default, so before JFSHD-109 the 31st group or department was
  never offered, and `/rest/api/3/project` is deprecated on Jira Cloud.
- **Rule:** a capped read is a picker list, not a checkpoint (§8), so it returns what it read and says so: `truncated` is
  true when the cap stopped the read before the end (Freshworks: the 50th page was full or linked a next page, so a
  catalogue of exactly 5,000 can also report it; Jira: 100 pages passed without `isLast`, an empty page or `total`,
  whatever their size). `GET /api/jira/projects` answers `truncated: boolean` and
  `GET /api/fresh/metadata` `truncated: ["groups", "workspaces", …]` (the catalogues that stopped at the cap); the rule editor shows a
  note under the picker (`jiraProjectsTruncated`, `freshListsTruncated`). Never cut a catalogue silently and never fail the whole response for it: the editor would
  then show an empty list with the error only in the console.
- **Rule:** the metadata routes (`/api/jira/*`, `POST /api/jira/jql/test`, `/api/fresh/metadata`) take their clients
  from `SyncEngine.jiraClientFor`/`freshClientFor`, the same cached, paced, site-registered clients the sync uses
  (`clientsForConnections` is built on them), never `new JiraClient(...)`. The catalogues are cached in the client
  (`MetadataListCache`, `src/services/http/metadataList.ts`; the groups and the ticket field types under one key per Freshservice workspace, §45): a running read is shared however long paced paging takes,
  and a finished one is reused for 60 seconds from its end (never from its start: a read that outlasts the TTL would
  otherwise start a second, parallel read); a failed read is dropped at once. A changed connection configuration replaces the client and so the
  cache. A Freshworks 403/404 gives an empty list, cached like any answer; a Jira error other than the first-page
  404/405 fallback fails the read, which is not cached.
- **Rule:** a failed metadata request answers 500 through `metadataFailure` (`src/routes/api.ts`), which on a provider
  rate limit adds `retryAfterSec` (the rest of the site's pause, also when `SiteRateLimitedError` stopped the read before a
  request; the editor's Retry waits for it, §32) and also pauses the connection's site and parks its jobs (`applyRateLimit`), like the sync. The shared client's
  429 ends a Freshworks budget hold (§20), so answering without the pause would let the worker and polling call the
  exhausted site at once.
- **Rule:** a catalogue read checks its site before every page (`assertSiteNotRateLimited`) and stops with an error when
  the site is paused or held, also by a parallel read or the sync. Pacing never waits out a pause (§20), and
  `GET /api/fresh/metadata` reads six lists at once: after a 429 in one, the others would keep paging (up to 50 pages
  each) into the exhausted site after the route had already answered.
- **Why:** a client per request was neither paced nor attributed to its site (§20), and the editor loads the same lists
  several times while a rule is edited; a short TTL keeps a group or project created a minute ago visible.
- **Known remainders:** a Freshdesk account with more than 5,000 companies offers only the first 5,000 in the editor; set
  another company by its id through the rule API or a declarative apply. The same holds for more than 5,000 Freshservice workspaces
  (`truncated` names `workspaces`; the editor notes it). The 60-second cache can hide a group, department or project created a moment ago until it
  expires or the connection is changed; `agents` of `GET /api/fresh/metadata` is read in full (up to 50 paced requests
  per load, shared with the sync's budget for that site) and fills the **User mappings** pickers (JFSHD-117), with the
  editor's note when `truncated` names it; `getAssignableUsers` still reads one page of 100 (`ASSIGNABLE_USERS_PAGE`):
  `GET /api/jira/project/:key/details` answers `assignableUsersTruncated: true` when that page was full and the editor
  notes it, and any other account id can be typed. `getCreateMetaFields` stops after 20 pages of 200 fields and says so
  (`truncated` in `GET /api/jira/createmeta`, shown as a check done in part, §32); auto-map and the sync's own read of the
  create screen use the first 20 pages without a note.
- **Check:** `src/tests/freshClient.test.ts` and `src/tests/jiraClient.test.ts` (paging parameters, caps and
  `truncated`, `Link` paging below 100 per page, the Data Center fallback only on the first page, TTL from the end of
  the read, a slow read shared, failures not cached, no page to a paused site),
  `src/tests/connections.test.ts` (one paced client per connection across the metadata routes, replaced on a
  configuration change, `truncated` in both responses, a 429 pausing the site and other failures not), `src/tests/clientReuse.test.ts`,
  `src/tests/dashboardFreshRouting.test.ts` (editor state and notes), `src/tests/dashboardWizardAdvanced.test.ts` (users
  and agents loaded and dropped on a connection change).

## 34. Alert destination secrets never leave the server and never cross channel types

- **Rule:** every secret field of an alert destination (`webhookUrl`, `apiKey` of an `OPSGENIE` destination, and
  `signingSecret` of a `GENERIC_WEBHOOK` destination, JFSHD-130) is
  stripped by `safeNotification` and replaced by `<field>Configured` and `<field>Masked` (`webhookUrl: ''`, `apiKey: ''`);
  no notification response (list, create, update, test errors, legacy settings routes) contains a raw secret, and error
  texts never quote one. The signing secret is the exception to the pair: a response has `signingSecretConfigured` only,
  with no `signingSecret` key and no masked form, because it is an HMAC key: its last characters are key material, and
  they identify nothing an operator needs beyond the fact that a secret is saved. A blank secret on `PUT /api/notifications/:id` keeps the stored one only when the stored record
  has the same channel (a blank `apiKey` needs a stored `OPSGENIE` record, a blank `webhookUrl` a stored record of the
  same webhook channel, so a `TEAMS` connector URL never becomes a `TEAMS_WORKFLOW` destination; otherwise 400
  `Opsgenie API key is required` / `Webhook URL is required`). Switching the channel type drops the other type's
  secret (`apiKey` and `opsgenieRegion` removed for webhook channels, `webhookUrl` `''` for `OPSGENIE`). The legacy
  `POST /api/settings/notifications` still keeps a blank URL across webhook channels (it has no Opsgenie channel).
- **Rule (signing secret):** only a `GENERIC_WEBHOOK` destination ever stores a `signingSecret`: create and update leave
  it out for every other channel, so a channel switch drops it and switching back does not bring it back. On
  `PUT /api/notifications/:id` a blank one keeps the stored secret only when the stored record and the update are both
  `GENERIC_WEBHOOK`, and a new value replaces it. The legacy `POST /api/settings/notifications` rewrites the first
  destination from its five fields, so it drops a stored `signingSecret` (as it drops `apiKey` and `opsgenieRegion`),
  also when the channel stays `GENERIC_WEBHOOK`: the destination is unsigned afterwards. The value is never trimmed
  (both sides must hold the same bytes), and a refused string answers 400 with the fixed `Signing secret must be 16 to 256
  printable ASCII characters without spaces`, which never quotes it. It is stored inside `notification_config`, so it
  is encrypted at rest with the other two secrets.
- **Why:** a secret returned to the browser can leak through screenshots, logs and shared sessions, and a secret kept
  across channel types would send alerts, or an Opsgenie key, to the wrong destination with stale credentials. The
  Opsgenie alias is a hash of the entity and error key, so it exposes neither the key nor the record text beyond the
  alert itself. Whoever reads a signing secret can sign requests that the receiver accepts as coming from the hub, and
  one kept across a channel switch would come back into use unseen when the destination is later made a generic webhook
  again, for whatever URL it has by then.
- **Check:** `src/tests/teamsWorkflowOpsgenie.test.ts` and `src/tests/apiSurface.test.ts` assert that no raw key, webhook
  URL or signing secret appears in any notification response, that a blank key is kept only for an `OPSGENIE` record, and that a type
  switch drops the other secret. `src/tests/notificationRouting.test.ts` (JFSHD-130): no response of create, list, read
  or update, nor of the legacy route, carries the signing secret or any key other than `signingSecretConfigured`; a blank
  one keeps it, a new one replaces it and a channel change drops it for good; only a generic webhook stores one on
  create; the fixed 400 on create and update; the legacy route dropping it; with an encryption key the database file
  holds neither the secret nor the webhook URL. `src/tests/dashboardAlerts.test.ts`: the secret is sent only for a
  generic webhook, an edit never shows it, and a refusal never repeats the typed value.
- **Known remainders:** a blank value never removes a saved signing secret (it is dropped only by a channel change or
  the legacy settings route, see the rule above): to stop signing, delete the destination
  and add it again without one (a receiver that does not verify ignores the two headers). The format of `signingSecret`
  is checked for every channel, although only `GENERIC_WEBHOOK` stores it.

## 35. Queue jobs run concurrently: claims, locks and reads

- **Rule:** the queue worker runs up to `QUEUE_CONCURRENCY` jobs at once (1–10, default 3; `queueConcurrency()` in
  `src/services/queue/queueWorker.ts`; `QueueWorkerOptions.concurrency` defaults to 1 for direct callers and tests).
  Each slot claims one job, runs it, and re-arms after 0 ms when it processed a job or after `pollIntervalMs` when
  idle. `queue_jobs.priority` holds the tier (`QUEUE_PRIORITY` in `src/db/database.ts`: `MANUAL` 10, `DISCOVERY` 20,
  `RESYNC` 30, `SWEEP` 40; lower is claimed first, strictly). Every insert sets the tier and `integration_id`; an
  enqueue of a record that already waits sets `MIN(priority, tier)` and never lowers it. Work an operator starts and
  waits for is `MANUAL`: `MANUAL_SYNC`, a manual link's initial sync (`enqueueLinkSync`, also when it takes over a
  waiting bulk resync job), the forced resync of one pair (`enqueueLinkResync`, JFSHD-104) and the requeue of a
  creation-intent resolve or reject. A new enqueue path chooses its tier
  deliberately (`DISCOVERY` is the default of `enqueuePollingEntities`, and of `pushQueueJob` for types other than
  `MANUAL_SYNC`). Every start maps the `0`/`1` of older builds to the tiers and backfills `integration_id`
  (docs/database.md, `queue_jobs`).
- **Rule:** the worker claims with `claimNextJob(fairness)`. PENDING rows whose `dedup_key` belongs to a running job are
  skipped, so a record's follow-up waits for its run instead of contending for its lock. A `MANUAL_SYNC` job has no
  dedup key, so it can be claimed next to a discovery job of the same record; the record locks below serialize them. The background tiers
  (`RESYNC`, `SWEEP`) are skipped while `maxBackground` (N − 1, only with N ≥ 2) of them run. Within the most urgent
  tier that has an eligible due job, each `integration_id` (NULL is a group of its own) offers its oldest job, and the
  winner is the integration with the fewest running jobs, then the one claimed least recently (`lastClaimed`, never
  claimed first), then the oldest job, then rowid. `claimNextJob()` without arguments keeps the plain order (tier,
  `scheduled_at`, rowid) for direct callers. The claim reads only index probes (`MIN()` skip scans over
  `idx_queue_fair`, one ordered probe per integration): it runs on the event loop, and a sweep or bulk resync can
  queue tens of thousands of rows.
- **Why:** with one job at a time (before JFSHD-124) a large sweep or bulk resync of one rule delayed every rule's
  discovery and manual pushes. Strict tiers keep operator work and discovered changes ahead of background work, the
  N − 1 cap keeps a slot for them while background work fills the others, and the per-integration choice keeps one
  rule's backlog from starving the other rules of the same tier.
- **Rule:** a dedup key can have two `PENDING` rows (JFSHD-149). An enqueue looks only for a `PENDING` row, so a record
  whose job is `PROCESSING` gets a follow-up; when that run goes back to waiting (a transient failure with backoff, a
  postponement by the schedule, a rate-limit pause or `RecordBusyError`, a restart), both wait. Code that only asks
  whether a job waits may read any of them (`SELECT 1`; the tier raise of `enqueuePollingEntities` updates every row).
  Code that answers with one waiting job, or refuses because of it, must choose among all of them:
  `enqueueLinkResync` takes the job that carries the requested direction, then one without a direction (which takes
  it), the older among equals, and returns null (409) only when every waiting job carries the other direction.
  - **Why:** it read one row, the older one, so a request for the direction of the follow-up was refused with
    `A resync of this pair in the other direction is already queued` while a job of that very direction waited, and a
    follow-up without a direction could not take the requested one.
  - **Known remainders:** among jobs that match equally (both carry the requested direction, or neither has one) the
    older answers. That is the run that went back to waiting, so it can be on backoff or parked, and the follow-up,
    due at once, may run before the job whose id the request returned. `enqueueLinkSync` (a manual link's initial
    sync) still reads one waiting row, unordered: it gives that job its direction whatever the job carried, so it
    never refuses, and two rows can wait for a new link only when a resync job of it is claimed, gets a follow-up and
    is postponed while the manual link writes its pairing artifacts under the link lock.
  - **Check:** `src/tests/apiLinkResync.test.ts` (a run that fails in the worker while the other direction is queued
    behind it; all 27 combinations of the two jobs' directions and the request, after a retry and after a
    postponement; a bulk resync follow-up raised to `MANUAL`).
- **Rule:** lock contention is not a failure. `RecordBusyError` (`src/services/sync/handlerSteps.ts`, message
  `Sync already in progress for <key>`, the prefix historical migration retries on) is thrown only before a handler
  wrote anything: by the pre-read check of both handlers, by `acquireRecordLocks` after the read, and by
  `SyncEngine.resyncLink` around its two reads. The worker postpones the job (`postponeJob`: attempt restored, outcome
  `deferred`, no alert, no log entry, kind `RECORD_BUSY`, deferral reason `Waiting for another sync of the same record`)
  by 5 s, doubling per
  consecutive wait up to 60 s, plus up to 1 s of jitter, and the slot goes straight on. A job that has waited longer
  than twice the job watchdog (30 minutes by default) takes the normal retry path (attempts with backoff, then
  `FAILED` and a "Critical Sync Job Failure" alert), so a lock nobody releases surfaces. Never throw
  `RecordBusyError` after a remote or local write: the job would re-run silently over a partial write. The lock
  sites inside the handlers' `try` blocks (a moved issue's new-key lock, the lock of a link created during the run)
  throw a plain error for that reason.
- **Rule:** a record read before its lock is taken is checked against writes made during the read. A handler takes
  `ctx.lockMark()` and checks the key it expects (`link:ID` when the event's record is linked, otherwise
  `jira:CONN:KEY` / `fresh:CONN:ID`) with `ctx.lockBusySince(key, mark)` **before** the provider read: a held key
  waits without a read. After the read, `acquireRecordLocks(ctx, keys, readMark)` takes every key, all or none, and
  throws when one is held or was released after the mark, because the other run may have written the pair after this
  run's read. `SyncEngine` remembers each release for 10 minutes (`releasedLocks`), longer than any read lasts (30 s
  request timeout, 10 s pacing). An unlinked Jira issue also takes `jiraid:<site>:<issue id>` (the Jira site key,
  `connectionSiteKey`) with its key lock and releases it in the same `finally`, so an issue moved to another project
  during its creation, polled under its new key by another rule on the same connection or on another connection to the
  same site (§18), is not created twice: that run waits, and its rerun finds the link by issue id or the same-site holder.
  A manual link takes the same key and answers `409` with `busy`.
- **Why:** with N slots a Jira job and a Freshworks job of one pair, or a job and a resync, overlap. A run that read
  the issue before the other run wrote it and then wrote with that copy would apply stale values (and could echo
  them back, §1); a lock check only at write time cannot see that.
- **Rule:** slots are armed only from `start()` and from their own continuation (`runSlot`), never from code inside a
  job: a timer carries the AsyncLocalStorage context it was created in, and `withLogRun` joins an active run, so every
  later job of that slot would log under that job's run. `stop()` clears every slot timer synchronously and then waits
  for all running slots (or a watchdog trip); a `start()` re-arms only idle slots, and a slot still finishing a job
  re-arms itself, so no slot gets two chains. Each job has its own watchdog: the first trip marks the worker unhealthy,
  stops all claims and calls `terminate()` once.
- **Rule:** the `missingRemote` mark is changed only by `setSyncLinkMissingRemote`; `saveSyncLink` keeps the stored
  one, so a run that saves a copy of the link read before another slot set or cleared the mark cannot undo it (§14).
- **Rule:** shutdown (`src/server.ts`) starts `queueWorker.stop()` first, at the signal, whose synchronous part stops every
  slot's claims. When the last connection is closed (`onClose`), it stops pacing (`rateLimitPause.stop()`) and drains polling,
  then awaits the queue drain with the migration drain. Stopping pacing while slots could still claim would let a job start
  unpaced during the drain, and a job claimed while a request still runs could be cut: the 60 s until the forced exit count
  from the signal and cover the slowest running job.
- **Rule:** an answer that begins during the shutdown carries `Connection: close` (the `onSend` hook in `src/server.ts`).
  Fastify runs `onClose` only when the last connection is closed, and it closes the idle ones once, at the signal. A browser
  keeps its connection, so a request that was running at the signal (a resync of a large rule, a bulk preview) would hold the
  shutdown for 72 s, and the forced exit would come first.
- **Known remainders:**
  - A watchdog exit takes the jobs of the other slots with it: their claimed attempts count at the next start, a job on
    its last attempt becomes `FAILED` (`Interrupted job exhausted its retry budget`), and an interrupted creation goes
    to marker recovery (§5, §7).
  - Two kinds of connection still hold a shutdown until the forced exit with code 1: one whose download (backup, log or trace
    export, migration items) had begun before the signal, so its headers were already sent, and one that never sent a request,
    which Node.js does not count as idle. The queue has stopped by then, so this delays the end but cuts no job. A timer that
    calls `closeIdleConnections()` is no way out: it cuts off the end of a download that a slow client has not read yet.
  - The slots share each site's pacing budget and can each meet the same 429 (§20); lower `QUEUE_CONCURRENCY` for low
    rate-limit plans.
  - Attachment transfers buffer up to 25 MB per download, so peak memory grows with `QUEUE_CONCURRENCY`.
  - A busy wait records `Waiting for another sync of the same record` as the job's deferral reason, never in
    `last_error` (the Queue page shows it as a `RECORD_BUSY` hold, §46), so the real error and the first-auth-rejection
    alert check survive the wait.
  - Historical migration items run next to the slots and meet `RecordBusyError` more often; an item retries it twice,
    5 s apart, and then fails (retry-failed syncs it again). A migration item carries only the record key or id, so
    its handler reads the record behind the same guard as a queue job (JFSHD-164). A moved issue whose new key is not
    linked has no pre-read key to compare (the id lock still serializes its creations).
  - API operations that refuse while a record is locked or `PROCESSING` (manual link, unlink, retire, creation-intent
    reject, connection changes, rule delete) answer 409 more often while several jobs run.
  - A sub-task moved to another parent while jobs of both parents run can lose one `synced_tasks` baseline update,
    which costs one redundant task write.
  - Tiers are strict: a large bulk resync holds back every rule's sweep until it drains; fairness applies only within
    a tier.
  - A schedule deferral idles its slot for `pollIntervalMs` (as before); the other slots continue.
- **Check:** `src/tests/queueConcurrency.test.ts` (slots, drain, watchdog, log runs, busy waits, background cap, both
  fairness rules), `src/tests/queueFairness.test.ts` (tiers, claim order, upgrade), `src/tests/staleSourceRead.test.ts`
  (read guards, the id lock across same-site connections), `src/tests/missingRemoteProbe.test.ts` (saves of copies
  read before the mark or the clear), `src/tests/serverLifecycle.test.ts` (QUEUE_CONCURRENCY wiring, shutdown order,
  a request that runs at the signal),
  `src/tests/queuePriority.test.ts`, `src/tests/lockRelease.test.ts`, `src/tests/concurrentOperations.test.ts` (real
  engine and worker with two slots: a manual and a discovery job of one unlinked record, a migration item and a
  discovery job in either order, both directions of one pair; one counterpart, no attempt used, no echo).

## 36. Text templates and the labels ⟷ tags merge

Rule-defined text (`titleTemplates`, `commentHeaderTemplates`) and the labels ⟷ tags merge (JFSHD-110) write content
that the opposite poll reads back, so each needs its own echo and loss guard. Configuration: docs/configuration.md §3.13.

- **Rule (one renderer):** every `{{name}}` in rule text goes through `renderTemplate`
  (`src/services/sync/textTemplate.ts`): one regex pass over `/\{\{(\w+)\}\}/g`, an unknown or valueless placeholder
  left verbatim, a substituted value never expanded again. `freshResolveFields` (`{{jiraKey}}`) and
  `jiraTransitionFields` (`{{freshId}}`) use it too. Never add another template engine or substitute in several passes;
  later template features extend this module.
  - **Why:** a second pass would expand a placeholder that a title, author name or field value happens to contain
    (`{{jiraKey}}` typed in a summary), and a value could inject text into another placeholder.
- **Rule (titles are create-only):** `titleTemplates` is rendered only by the shared create builders
  (`buildJiraToFreshCreateInput`, `buildFreshToJiraCreateInput` in `ruleMapping.ts`), pure and synchronous, after their
  "title is required" check. Only the counterpart's id is offered (`{{jiraKey}}` in the Freshworks subject,
  `{{freshId}}` in the Jira summary): the created record has no id before the create call. Updates copy the plain title,
  so the prefix disappears from the created record at the next title change on its source side or at a forced sync from
  it. Title templates have no mapping signature.
  - **Why:** every `createWithRecovery` attempt and the rule preview must render the same title, and no await may come
    between `skipSameSiteRecord` and `beginCreationIntent` (§18). Re-rendering on updates would have to tell the
    template's own output from a user's edit on every pass.
- **Rule (anchored strip with this pair's own id):** when an update of a linked pair copies the title of the templated
  side (Freshworks subject → Jira summary for `freshSubject`, Jira summary → Freshworks subject for `jiraSummary`),
  `stripFreshSubject` / `stripJiraSummary` remove the affix rendered with **this link's** id (`link.jiraIssueKey`,
  `link.freshTicketId`): only when the value starts with the rendered prefix (after `trimStart()`) and ends with the
  rendered suffix (after `trimEnd()`), once, the rest trimmed; any other value is copied unchanged. The template must
  hold the title placeholder exactly once (validated; `stripRenderedTemplate` returns the value unchanged otherwise).
  Change detection, snapshots and checksums keep the raw stored titles. The handlers and the preview share
  `jiraToFreshUpdateSubject` / `freshToJiraUpdateSummary`.
  - **Why:** the creation snapshot holds the stored, rendered title (§1), so the next poll sees no change. But a user's
    edit of `[P-1] Printer` on the templated side would carry the prefix to the other side, and every later round would
    add it again. Removing only this record's own affix keeps a title that merely looks like another record's
    (`[P-2] …`) intact instead of guessing (§3), and removing it once keeps a deliberate `[P-1] [P-1] x` from losing both.
- **Rule (headers are escaped plain text, outside the image passes and the hashes):** `renderCommentHeader`
  (`commentSync.ts`) renders the header once per comment. Jira → Freshworks escapes the whole rendered string
  (`<strong>${escapeHtml(header)}</strong><br/>`); Freshworks → Jira writes one `strong` text node in a paragraph of its
  own. The header is added outside the `<em>[Image: token]</em>` replacement of `renderFreshNoteBodyWithMedia` and
  outside `embedInlineMedia`, and it never enters `jiraCommentHash` / `freshNoteHash`. Absent templates render the old
  headers byte for byte; `false`, or a header that renders empty, writes none.
  - **Why:** escaping only the values would let template text add markup; a header inside the media pass could be
    matched by a token replacement; a header in the hash would make a template change look like an edit of every source
    comment and rewrite every copy. A template change edits no existing copy: a copy gets the current header only when
    its source is edited.
- **Rule (an agent's Freshworks conversation is named by its user):** `freshNoteAuthorWithSource` (`commentSync.ts`)
  takes `from_email` as the author only for an incoming conversation (or one without `incoming`); for an agent's
  conversation (`incoming: false`) it resolves `user_id` first (`getUserDisplayName`: agent, then requester or contact)
  and falls back to `from_email`, then `Freshworks User`.
  - **Why:** Freshdesk fills `from_email` of every agent conversation, public or private, with the helpdesk mailbox
    (`support <support@…>`), so every agent's comment in Jira was headed by the mailbox (seen live on 2026-12-21);
    Freshservice leaves it empty on notes. The header is outside the hash (rule above), so the change rewrites no copy.
  - **Known remainder:** on Freshservice, `GET /api/v2/agents/<id>` and `/requesters/<id>` answer HTTP 403 unless the
    connection's agent has an account-level admin role (Account Admin; workspace roles such as IT Agent, IT Supervisor
    or Workspace Admin are not enough, checked live on 2026-12-21), and the header says `Freshworks User`. The debug
    trace's header line names the cause (`author`: `fallback (user … is not readable (HTTP 403) …)`).
  - **Check:** `src/tests/commentFormatting.test.ts` ("an agent's conversation (incoming false) …", "the header trace
    line names …"), `src/tests/freshClient.test.ts` ("userLookupForbidden …").
- **Rule (no `[###` in rule text):** title and header templates containing `[###` are rejected (`src/routes/api/bodySchemas.ts`).
  - **Why:** `[###jira-sync-hub:…]` starts the pairing, creation and comment markers that pairing detection, marker
    stripping and creation recovery look for (§2, §5); rule text must never imitate one.
- **Rule (merge, not overwrite):** every labels ⟷ tags mapping (`isLabelTagMapping` in `labelTagMerge.ts`: Jira
  `labels` or `fields.labels` with Freshworks `tags`, any direction) merges on updates, with or without a filter
  (`mergeLabelTags`). Managed items are `applyValueMapping(filterLabelTags(source))`, the same functions for the source
  and the base. With a base (the source side's previous snapshot value of the mapping's source field) the target keeps
  its items and order, drops the managed items removed since the base and appends those added. Without one (no previous
  snapshot, `forceFieldSync`, a changed signature of the mapping or of `@labelTagFilter`, and Freshworks → Jira while
  `labels` is pending) the result is the union and nothing is removed. The field is written only when the result
  differs from the target as a set (`sameLabelTagSet`). A create writes the mapped list.
  - **Why:** a plain copy removed every label or tag that existed only on the target (routing tags of a Freshworks
    automation, labels of another Jira team). Without a trustworthy base the hub cannot tell a removal on the source
    from an item that was never synced, so it only adds; that is why a forced sync never removes.
- **Rule (filter the source items, before the value mapping):** `labelTagFilter` filters the source list of each
  direction (Jira labels in Jira → Freshworks, Freshworks tags in Freshworks → Jira) in `mapCustomFieldsJiraToFresh` /
  `mapCustomFieldsFreshToJira`, before `valueMapping`; the merge applies the same filter to source and base. An item the
  filter excludes is never added to the target and never removed from it.
  - **Why:** patterns are written in the source's vocabulary, and excluded routing items on the target (the Bug
    escalation template's `jira-escalation` tag) must survive.
- **Rule (read the target before the write):** the merge's target is the target record as read in this run, under its
  locks, before the labels or tags are written (`targetFreshTicket ??= getTicket`, `targetJiraIssue ??= getIssue`),
  never a snapshot. No `RecordBusyError` can follow, since nothing was written yet (§35).
  - **Why:** a snapshot would drop target-only items added since the last sync.
- **Rule (the target baseline moves by this run's difference, not by the written list):** when the opposite direction
  also syncs labels ⟷ tags (`labelTagsSyncedBack` in `labelTagMerge.ts`: the rule runs it and a labels ⟷ tags mapping
  serves it on update), the target-side baseline becomes `mergeLabelTags` of this run's inputs applied to the
  **previous** target baseline, also when nothing was written because the target already held the result (an explicit
  `labelsAlreadyMatched` in `freshToJira.ts`; not when the conflict policy skipped the field, or when shaping, e.g. a
  tag with a space, or Jira's edit screen left `labels` out). Moving it clears that side's checksum, as
  `recordFreshWrite` / `recordJiraWrite` do. A one-way rule or mapping records what was written, as before.
  - **Why:** the read target can hold the target side's own unsynced edits (an agent added or removed a tag since the
    last opposite poll). Recording the written list would take them into the baseline, so the opposite poll would
    never see them and the pair would stay diverged; recording nothing on a no-op merge loses the next edit there the
    same way. With the previous baseline moved by the delta, the opposite poll sees exactly the target's own edits,
    and our items, already on the other side, are not copied back (§1). A baseline moved behind an unchanged checksum
    is never read: the opposite run returns early on the checksum. A baseline moved for labels that were never written
    makes the next Jira change remove that tag from Freshworks.
  - **Check:** `src/tests/labelTagSync.test.ts` ("edits on both sides between polls …": 192 cases of edits on both sides,
    every policy and poll order, then quiet rounds; "a difference the target already holds still moves its baseline",
    with both checksums set first; "a tag shaping leaves out … does not move the Jira baseline").
- **Rule (a signature that does not rewrite on upgrade):** `mappingSignatures` adds `@labelTagFilter` only for a rule
  with a filter; `jiraConfigChanged` / `freshConfigChanged` also check that key by name, so removing a filter counts as a
  change.
  - **Why:** a key on every rule (the checksum of an empty filter) would make every existing pair look changed after the
    upgrade; without the name check, an unchanged pair would never notice a removed filter.
- **Known remainders:**
  - The delta baseline assumes the provider stores labels and tags as written. A provider that rewrites an item (for
    example its case) makes the next opposite poll see it as one item removed and one added. A value mapping that maps
    two source items to one target item (or the reverse) loses information by itself and can keep a pair diverged.
  - The strip uses the rule's current template, not the one a pair was created with: after a template is changed or
    removed, the old affix of earlier records is no longer removed, and an edit of such a title carries it to the other
    side (the link stores no creation-time template, by design: create-only, nothing re-rendered).
  - A Jira summary cut to 255 characters at creation is a shortened copy, and nothing records that. A Jira → Freshworks
    write of the summary without a source change (a forced sync, no Jira snapshot, a changed summary mapping) strips the
    affix and writes the shortened text over the full Freshworks subject.
  - A Jira issue moved to another key after a templated create keeps `[OLD-1]` in the Freshworks subject. It no longer
    matches `link.jiraIssueKey`, so the next subject copy carries it into the Jira summary.
  - With a `valueMapping` on the summary or subject mapping, the strip runs after the value mapping; it matters only if
    the value mapping changes the prefixed title.
  - A Jira → Freshworks comment whose inline media is not finished (`inline_media_complete` 0 or `NULL`) and whose expected note
    body changed because its header changed (a template change, a `{{jiraKey}}` after a move, or, as before, an author's
    new display name) fails the recovery guard (`equivalentFreshNoteBodies`), which takes the difference for a target
    edit: the comment is skipped on every pass of the link (the reads repeat, nothing is written) and its `[Image: …]`
    placeholder stays. Ignoring the header in that comparison would weaken the guard and rewrite the old copy with the
    new header.
  - The merge and the set comparison are case-sensitive; only filter matching ignores case. A provider that changed an
    item's case would make the other side see a change.
  - Removing a filter sends every pair of the rule through the full comparison once; a rule without a labels ⟷ tags
    mapping only logs a `SKIPPED` "no field changes" entry.
  - Freshworks → Jira reuses `targetJiraIssue` when it was read before a status transition of the same run; it is stale
    only if the rule's transition fields set labels (§30).
  - The preview's `tags` / `labels` row shows a forced sync like the rest of an UPDATE preview (§10): it merges
    without a base and only adds, while a poll that writes the field also removes what the source removed.
  - The preview's `comment header` row uses the last item of the provider's comment list (oldest first), not a sort on
    `created`; on `CREATE` the new record's id stays a literal placeholder.
- **Check:** `src/tests/textTemplate.test.ts` (single pass, anchored strip, the 255-character cap),
  `src/tests/titleTemplates.test.ts` (creates in both directions; A→B, B→A, A→B rounds under every conflict policy; a
  prefixed edit converging; create-only; another record's prefix; the cap), `src/tests/labelTagMerge.test.ts` (filter,
  union, difference, value mapping, signatures), `src/tests/labelTagSync.test.ts` (target-only items kept both ways,
  DENY and ALLOW, order, no echo under every conflict policy, filter edits writing once), `src/tests/commentFormatting.test.ts`
  (custom headers, `false`, escaping, no rewrite after a template change), `src/tests/rulePreview.test.ts` (rendered and
  stripped titles, merged tags, the header row), `src/tests/api.test.ts` (validation, `null` removal).

## 37. Operating schedules are evaluated in the rule's time zone

A rule's operating schedule (JFSHD-112: `scheduleTimezone`, `workingDays`, `holidayDates`, `workingHoursFrom` /
`workingHoursTo`, `workingOnWeekends`) holds automatic work: polling directions, queued `POLLING` jobs, health
monitoring and Poll Now. Configuration: docs/configuration.md §3.12; evaluation: docs/sync-engine.md §16.

- **Rule (one implementation):** `isWithinSchedule` in `src/services/sync/scheduleHelper.ts` is the only evaluation of a
  schedule. `PollingService`, `assertWithinSchedule` (both handlers), sub-task sync, Poll Now (`POST
  /api/integrations/:id/poll`), `isPollingExpected` (health problems, Inbox polling items, `sync_hub_integration_active`),
  the live runner (`scripts/test-live.mjs`, from `dist`) and the rule editor's preview all call it. The module imports
  only a type from `src/types`, so the browser bundle imports it directly; never re-implement the check, the next-window
  search or the reason text in `src/web` or anywhere else, and keep the module free of server-only imports. The
  Dockerfile's `web` stage copies this one file next to `src/types` and `src/web` (§26), so a new import in it from
  elsewhere under `src` breaks the image build (`Cannot find module` in `npm run build:web`).
  - **Why:** a second copy drifts on exactly the cases that are hard to see (DST days, overnight windows before a
    non-working day, holidays in another zone than the browser's), and the preview then says Active while the server
    defers, or the reverse.
- **Rule (the schedule comes before the recovery errors, JFSHD-207):** both handlers call `assertWithinSchedule` before
  they throw "awaiting … recovery" for a linked pair whose other direction has to finish first (`pendingCreationRecovery`,
  `pendingJiraDescription`). A new error of that kind goes after the schedule check too.
  - **Why:** the recovery that would clear the flag waits for the schedule as well, so outside it the job can only fail. A
    job still queued or retrying when the window closed (polling queues none outside it) took the retry path, ended
    `FAILED` after about eight minutes and raised failure alerts, although nothing was wrong. A manual push and a
    historical migration bypass the schedule and still meet these errors; an explicit resume (`resumeCreationRecovery`)
    bypasses both.
  - **Check:** `src/tests/recoveryFollowupFilters.test.ts` (the three flags with a closed schedule: deferred with
    `scheduled_by` `SCHEDULE`, no attempt, alert or `FAILED` entry; a manual push still throws; a resume still completes).
- **Rule (local wall clock, the instant's own day):** the day, the holiday (`YYYY-MM-DD`) and the time of day are read
  in the rule's zone (`localTime` through `Intl.DateTimeFormat`, no extra dependency). The day of the instant decides:
  an overnight window stops at midnight before a non-working day or holiday, and its after-midnight part runs on a
  working day that follows one. `workingDays`, when set, replaces `workingOnWeekends`.
  - **Why:** evaluating the window against "the day it started" would need a second calendar rule for every overnight
    case; one predicate per instant is what both the deferral and its confirmation can share.
- **Rule (a typed local time):** `localInstants` gives every instant a local date and time can mean: none in the hour the
  clock skips, two in the one that repeats, with their UTC offsets. A feature that stores a moment an operator typed uses it
  and asks when there are two (maintenance windows, §23); `wallInstants`, which silently takes the end of a gap, is for
  the recurring schedule only.
- **Rule (`nextAvailable` is confirmed, positive and terminating):** `findNextAvailable` tries only the instants where
  allowed time can begin (local midnight and the window start of each working, non-holiday day, mapped to instants by
  `wallInstants`: a time in a DST gap becomes the end of the gap, a repeated time gives both occurrences; plus the
  clock change of that local day, `clockChangeBetween`, since a fall-back change can set the clock back into the window,
  e.g. `00:30`–`01:30` at 01:45 reopens at the change) and returns
  the first one strictly after `now` that the same predicate allows. The search is bounded (`7 × (holidays + 4)` days);
  past it the result is `now + 24 h`. Never return a computed instant without that confirmation, and never return
  `now` or earlier.
  - **Why:** `QueueWorker` postpones a `ScheduleDeferredError` to `nextAvailable` without using an attempt (kind
    `SCHEDULE`; the schedule reason is stored as the deferral reason, not in `last_error`, and the Queue page shows it
    as a hold, §46). An instant
    that the predicate refuses (a start inside a spring-forward gap, the wrong occurrence of a repeated hour, a holiday
    in the rule's zone) defers again at once: an endless loop that never fails the job; a zero or negative delay spins
    the slot. The confirmation turns every DST corner case into "later, but allowed".
- **Rule (legacy rules unchanged):** with no `scheduleTimezone` (or `UTC`) the wall clock is read with the `getUTC*`
  methods and `wallInstants` returns the instant itself, so UTC rules make exactly the old allow/deny decisions;
  `workingOnWeekends: false` without `workingDays` still yields `Weekend execution disabled (…)`. The new columns are
  nullable (`ensureColumn`), an empty list is stored as `NULL`, and the dashboard sends `workingDays: null` when its
  toggles equal what `workingOnWeekends` gives (§19), so an untouched rule reads back as before.
  - **Why:** existing deployments must see no change after the upgrade. Only some next-window times differ: they are
    now the first allowed instant (Sunday evening with Monday–Friday and `22:00`–`06:00` defers to Monday 00:00, not
    Monday 22:00), and the reason names the date (`paused until Monday 2026-12-07 08:00 UTC`).
- **Rule (validated on save, tolerant on read):** the API accepts only IANA names (`isValidTimeZone`; fixed offsets
  such as `+02:00`, which `Intl` would take, are refused), weekdays 0–6 (at least one; duplicates removed) and real
  dates, at most 366. A zone that differs from the runtime's name only in letter case is stored in the runtime's case
  (`canonicalTimeZoneCase`: `utc` → `UTC`); any other name, such as the alias `Europe/Kyiv` (resolved by the runtime to `Europe/Kiev`), is stored exactly as
  written, letter case included. On read,
  `effectiveTimeZone` falls back to UTC and invalid days and dates are dropped; the evaluation never throws.
  - **Why:** a stored rule with a bad value must still be polled and deferred deterministically, not fail every job.
- **Known remainders:**
  - The day of the instant decides for overnight windows (above): with Monday–Friday and `22:00`–`06:00`, Monday
    00:00–06:00 runs and Saturday 00:00–06:00 does not. A shift that "belongs" to the day it started cannot be expressed.
  - A stored zone that a later Node/ICU release drops or renames without an alias is evaluated as UTC without a
    warning, and every save of that rule (editor, enable switch, native import of its export) returns `400` until the
    zone is corrected or cleared. Node 22 lists `Europe/Kiev` in `Intl.supportedValuesOf('timeZone')` but
    accepts `Europe/Kyiv` and `UTC`, which that list leaves out; validation therefore uses `Intl.DateTimeFormat`, not
    the list.
  - Health staleness counts from the direction's last completed cycle (or the end of the rule's last maintenance), not from the moment
    the schedule opened. Right after the schedule opens (each morning, after a weekend or a holiday) a direction whose
    last cycle is older than `max(3 × pollingIntervalSeconds, 600)` seconds is reported stale until its first cycle
    completes, usually seconds later. The expression of the Prometheus polling-stalled alert in docs/deployment.md is
    true in the same window.
- **Check:** `src/tests/scheduleAndSettings.test.ts` (UTC parity, time zones, working days, holidays, overnight
  windows, DST spring-forward and fall-back dates, `nextAvailable` strictly later and allowed, persistence),
  `src/tests/pollNow.test.ts` (the 409 reason). When changing the module, run the
  suite and check that every `nextAvailable` it returns is allowed by `isWithinSchedule`.

## 38. Alert routing fails closed: nothing widens a destination

An alert destination (JFSHD-130) can be limited to the failures of some sync rules (`integrationIds`) and can leave out
system alerts (`includeSystemAlerts: false`). Configuration: docs/configuration.md §2.3; routes: docs/api-reference.md
(Saved Failure Alert Notifications).

- **Rule (one predicate):** `isRouted` in `src/services/notifications/alertService.ts` is the only routing decision. An
  alert with `integrationId` is a rule failure: a destination receives it when its `integrationIds` is omitted or empty
  (every sync rule) or contains the id. An alert without one is a system alert (`Sync server crashed`, `Database backup
  failed`, and the alert of a queue job whose payload names no rule): a destination receives it unless
  `includeSystemAlerts` is `false`. `sendFailureAlert` checks it after the `enabled`, configured, `notifyOnFailure` and
  `notifyOnPermanentFailOnly` filters and before the deduplication and the budget of 10 alerts per 10 minutes, so an
  alert routed elsewhere takes no deduplication slot, uses no budget and is not counted as suppressed for that
  destination. The test alert ignores routing.
- **Rule (a rule failure passes `integrationId`):** every `sendFailureAlert` call that reports the failure of a rule
  passes the rule's id: both handlers (`failedIntegrationId` in `jiraToFresh.ts` and `freshToJira.ts`), the three queue
  worker alerts (`job.payload.integrationId`, when it is a string) and `Polling discovery repeatedly failed` in
  `src/server.ts`. A new call that leaves it out sends a system alert: it reaches every destination that has system
  alerts on, whatever its rule list, and no destination that has them off. The deduplication key and the Opsgenie alias
  are unchanged: both are built from `entityKey` and the error text, and `integrationId` is in neither.
- **Rule (no write widens a destination):** an empty list means every rule, so nothing empties or drops a list on its
  own. `PUT /api/notifications/:id` replaces the record, but `integrationIds` and `includeSystemAlerts` omitted from the
  body keep their stored values (`notificationSchema` gives them no default); only an explicit `[]` returns a
  destination to every rule. The legacy `POST /api/settings/notifications`, whose body has neither field, keeps both for
  the first destination (`AppDatabase.setNotificationConfig`). Deleting a sync rule does not remove its id from the
  destinations: the id that stays matches nothing, while removing the last id of a list would turn one team's channel
  into a channel for every rule. Ids are not checked against the existing rules on save. Every notification record in
  a response carries `integrationIds` (`[]` when unset) and `includeSystemAlerts` (`true` when unset), and the dashboard
  sends both on every save. Stored `integrationIds` that are not an array of strings make the destinations unreadable
  instead of being read loosely (§25). A change of the routing as it applies, like a change of
  `signingSecret`, resets the destination's deduplication and budget (the fingerprint in `refreshDestinations`); storing
  a default (`[]`, `true`) or the same ids in another order is not a change.
- **Why:** a destination limited to one team's rules must not show that team the record keys and error text of other
  rules. Every default that reads a missing value as "all" breaks that without an error: a dashboard loaded before the
  upgrade or a script that saves the destination without the new fields, the legacy route, or a cleanup of a deleted
  rule's id. A destination that went silent is visible on the Notifications tab; a widened one is noticed only when
  someone reads a failure that was not meant for them. Routing runs before the budget so that the failures of one rule
  cannot use up the budget of destinations that never receive them.
- **Check:** `src/tests/alertService.test.ts` (a rule failure only to destinations routed to that rule or to every rule;
  a system alert unless the destination excludes them; an alert routed elsewhere using no deduplication slot or budget
  and not reported as suppressed; a changed rule list, system-alert switch or signing secret resetting the
  deduplication), `src/tests/notificationRouting.test.ts` (ids trimmed and deduplicated, a destination without routing
  answering the defaults and storing neither field, `PUT` keeping omitted routing and replacing only the field it
  sends, an id without a rule accepted, the legacy route keeping the routing, delivery only to the routed destinations
  and a deleted rule's id left in place), `src/tests/unreadableNotifications.test.ts` (the stored shapes),
  `src/tests/dashboardAlerts.test.ts` (the routing sent on every save, an unticked list as `[]`, the rule options with
  unreadable and deleted rules, the line under the checkboxes, the summary of a saved destination, the markup) and
  `src/tests/dashboardInbox.test.ts` (entering the Notifications tab reloads the rule list). When adding a
  `sendFailureAlert` call, decide whether it is a rule failure and pass `integrationId` if so.
- **Known remainders:**
  - A destination that receives only system alerts has no setting of its own: an empty list means every rule. A list
    whose ids all match no rule has that effect (see the next remainder).
  - A destination whose listed rules were all deleted receives no rule failures. Only its line on the Notifications tab
    says so (`No existing sync rule (its rules were deleted)`, and the editor lists each such id as `Deleted rule` so it
    can be unticked); health, the Inbox and metrics do not report it.
  - An imported rule gets a new id (the export leaves the id out), so routing to a rule does not survive an export and
    import; tick the new rule again.
  - The delete confirmation's warning `This is the only enabled alert destination` counts enabled destinations only: it
    does not appear for the only destination that receives a given rule's failures or the system alerts while another
    enabled destination exists.
  - Unticking a rule and ticking it again can leave the same ids in another order, which the editor counts as a change:
    `Send test` of that destination stays disabled until the form is saved or cancelled. Nothing else depends on it.

## 39. Encryption key rotation is all-or-nothing and happens only at startup

`SETTINGS_ENCRYPTION_KEY_PREVIOUS` (JFSHD-130) makes one start re-encrypt the stored credentials from an old key to the
key in `SETTINGS_ENCRYPTION_KEY`. Operator procedure and backups: docs/deployment.md (Rotating the encryption key);
storage: docs/database.md (Encryption at Rest).

- **Rule (one startup step, key by key):** the rotation is part of `AppDatabase.encryptStoredSecrets`, the step that
  already encrypts plaintext at a start with a key. The previous key is the `AppDatabase` option
  `previousEncryptionKey`; only `src/server.ts` reads the environment variable. Both keys are trimmed, and a blank one
  counts as unset. The step visits the settings rows `jira_config`, `fresh_config` and `notification_config` and then
  the `config` of every connection, and treats each value in this order: plaintext is encrypted with the current key; a
  value the current key decrypts is left as it is; a value the previous key decrypts is re-encrypted with the current
  key and counted; a value neither key decrypts throws. The previous key is derived only when a value reaches the
  third case, so a variable left set costs later starts nothing, and a previous key equal to the current one rewrites
  nothing.
- **Rule (all or nothing):** the step is one transaction. With a previous key, a connection or `notification_config`
  that neither key decrypts makes the constructor throw the fixed `Stored credentials could not be decrypted; check
  SETTINGS_ENCRYPTION_KEY and SETTINGS_ENCRYPTION_KEY_PREVIOUS`: the transaction rolls back, no stored value is changed
  (not even the plaintext values of that start) and the service does not start. Without a previous key the text is, as
  before, `Stored credentials could not be decrypted; check SETTINGS_ENCRYPTION_KEY`. The legacy rows `jira_config` and
  `fresh_config`, which nothing reads, never stop a start (JFSHD-142, §25): one that the previous key decrypts is
  re-encrypted and counted, one that neither key decrypts is left untouched. `secure_delete` is on for the step and the
  WAL is checkpointed with `TRUNCATE` after it, so the values under the old key stay in neither the database file nor
  the WAL.
- **Rule (a previous key needs a current one):** `SETTINGS_ENCRYPTION_KEY_PREVIOUS` without `SETTINGS_ENCRYPTION_KEY`
  throws `SETTINGS_ENCRYPTION_KEY_PREVIOUS is set without SETTINGS_ENCRYPTION_KEY; set the new key in
  SETTINGS_ENCRYPTION_KEY, or remove both` before the data directory or the database file is created or opened. With no
  current key the old rows could only stay unreadable, and new ones would be stored in plaintext.
- **Rule (reported, never quoted):** `AppDatabase.rotatedSecrets` is `null` when no previous key was given, otherwise
  the number of values re-encrypted from it at this start. `src/server.ts` logs at `info`: above zero, `Encryption key
  rotation complete: the stored credentials that were encrypted with SETTINGS_ENCRYPTION_KEY_PREVIOUS are now encrypted
  with SETTINGS_ENCRYPTION_KEY; remove SETTINGS_ENCRYPTION_KEY_PREVIOUS` with the field `reencrypted`; at zero,
  `SETTINGS_ENCRYPTION_KEY_PREVIOUS is set, but no stored credential is encrypted with it; remove it`. The three error
  texts and both log lines are fixed: the caught decrypt error is discarded, and no message, log line or error carries
  a key or stored text (§25).
- **Rule (no command, no rotation under a running server):** do not add a CLI command or a route that rotates. A second
  process on the database breaks "one server process per database" (the `AppDatabase` constructor returns `PROCESSING`
  jobs to `PENDING` and pauses or fails running migrations), and a running server keeps the key it derived at its start: after a
  rotation behind its back it could decrypt none of the rotated values and would write new ones with the old key.
- **Why:** JFSHD-130: a start with a changed `SETTINGS_ENCRYPTION_KEY` was refused, so the only way to a new key was the
  lost-key procedure, which enters every credential again. The `enc:v1:<iv>:<tag>:<ciphertext>` format carries no key
  id, so the only way to tell which key wrote a value is to try them in order, and a value neither key decrypts cannot
  be told apart from a damaged one. A rotation that stopped half way would leave a database that needs both keys with
  nothing recording which value has which, hence one transaction. The start takes no backup of its own before a
  rotation: it would be one more copy of every credential under the key that is being retired, left on disk after the
  rotation; the operator creates one and decides how long it lives.
- **Check:** `src/tests/settingsEncryption.test.ts` (every secret re-encrypted once, later starts changing nothing and
  the old key alone refused afterwards; a mixed state of plaintext, new-key and old-key values with only the last
  counted; a value that is read and that neither key decrypts refusing the start with every row as it was; a legacy row
  under a lost key left alone and one under the previous key re-encrypted; a previous key without a current one refused
  before the database is created; a blank previous key, a padded one and one equal to the current key; no value of the
  old key left in the database file or its WAL) and `src/tests/serverLifecycle.test.ts` (both log lines with the
  `reencrypted` count, the refusal without a current key before the database is created, and no key in the output).
- **Known remainders:**
  - Backups made before the rotation still hold the credentials under the old key, and they stay marked downloadable:
    `BackupService.secretsEncrypted` sees only the `enc:v1:` prefix, not the key. To restore one, start with the new key
    in `SETTINGS_ENCRYPTION_KEY` and the old one in `SETTINGS_ENCRYPTION_KEY_PREVIOUS`. After a key compromise the
    rotation protects nothing the old key already encrypted: delete those backups and replace the provider credentials
    themselves.
  - A refused rotation still leaves the schema changes of that start applied: `initSchema` commits before the step
    runs. Only the stored credentials are untouched.
  - `scripts/test-live.mjs` decrypts the connections with `SETTINGS_ENCRYPTION_KEY` only, so a run between the edit of
    its environment file and the restart that rotates fails with the decrypt text.

## 40. A rollback is an ordinary local save; history and audit never store secrets

Rule history with rollback and the admin audit log (JFSHD-127). Routes: docs/api-reference.md
(`GET /api/integrations/:id/revisions`, `POST /api/integrations/:id/revisions/:version/rollback`,
`GET /api/audit/admin`); tables: docs/database.md §3.15, §3.16; behaviour: docs/sync-engine.md §18; dashboard:
docs/configuration.md §4.5 and §19 above.

- **Rule (one write path):** a rollback validates the revision's snapshot with `integrationSchema`, builds the rule
  from it with `buildIntegrationRule(body, null)` (never with the stored rule: its fallbacks would keep stored values of
  settings the snapshot does not have, such as `triggerFilters` of a legacy `BASELINE`) and saves it through `saveRule` in `src/routes/api.ts`, the same function as
  `POST /api/integrations` and a declarative apply (§41): the guards of `ruleSaveRefusal` (connection types, a slug
  another rule has, an enabled rule's connections, the link, busy and creation-intent guards),
  `initializeMappingSignatures` of the rule as stored *before* the save, then `saveIntegration`, with no `await` between
  the guards and the write. Never write the rule row, or the revision, any other way.
- **Rule (instance state stays):** the rule keeps its id, `createdAt`, current `jiraConnectionId`,
  `freshConnectionId`, `slug` (its identity for a declarative apply, §41) and `enabled`; everything else comes from the
  snapshot. A snapshot equal to the stored rule (those aside) after normalisation (the built rule is compared, not the
  raw snapshot) is refused with 409 rather than saved. `buildIntegrationRule` must therefore match `upsertIntegration` / `mapIntegrationRow` storage defaults and
  normalisations (such as `{ jiraFilters: [], freshFilters: [] }` when `triggerFilters` is omitted, and `undefined` for
  blank optional text columns), otherwise a legacy snapshot sees a phantom diff before save and answers 200 without
  recording a revision.
- **Rule (nothing remote is undone):** a rollback writes only the local rule. Pairs replay the restored mappings
  through their mapping signatures at their next sync, like after an edit; everything already written to Jira or
  Freshworks stays. Every text that offers a restore says so (the confirmation's impact lines, the docs).
- **Rule (the revision is part of the write):** `saveIntegration(rule, revision?)` and `deleteIntegration(id,
  revision?)` record the revision inside their own transaction, with the rule read back after the write (before it
  for a delete) as the snapshot, without timestamps. A write that changes nothing records none; a failed write (a
  `LegacyLinkConflictError`, an import that fails half way) leaves none. A new path that writes a rule calls
  `saveIntegration` with the caller's `RevisionContext` (`actorOf(req)` in the API); the default actor is `system`.
- **Rule (history outlives the rule):** `integration_revisions` has no foreign key to `integrations`, deleting a rule
  adds a `DELETE` revision, and `purgeExpired` touches neither it nor `admin_audit_logs`. A rollback needs an existing
  rule (404 otherwise); the history of a deleted rule stays readable.
- **Rule (no revision field on a rule):** `changeNote` is removed from the body before `buildIntegrationRule` and
  stored on the revision only; `currentVersion` is only in the `summary` of `GET /api/integrations`. A rule object
  carries neither, because clients post rule rows back as they are (§19).
- **Rule (every mutation is audited, nothing secret is):** one `onResponse` hook (`registerAdminAudit` in
  `src/services/http/adminAudit.ts`) writes a row for each authenticated mutation request, its status as `outcome`,
  refused ones included. Every non-GET route is either in `AUDITED_ROUTES` (action and resource type) or in
  `READ_ONLY_POSTS`; a new route must be added to one of them (a test enumerates the registered routes). Summaries are
  built by the handler with `auditDetails` from allowlisted fields only: never `req.body`, never an email, token, API
  key, webhook URL or signing secret (a secret only as `set`, `replaced`, `kept` or `cleared`; a destination's from what
  the write stored, never from the request, whose blank or ignored fields would read as kept or set). The hook never
  throws and never changes the response.
- **Known remainder:** Fastify runs `onResponse` only when the answer was sent. A request whose client left before (a
  closed tab, a proxy timeout) is carried out and has no audit row.
- **Rule:** a helper shared by routes that answers with `reply` also sets the audit details; the route returns what the
  helper returned and never looks into it. `reply` is thenable: awaited after `send` it gives `undefined`, and the
  `TypeError` that follows is only a line in the server log, because the client already has its answer. A route suite
  sees it when it gives Fastify a logger and asserts that no error was written (`src/tests/apiBulkLink.test.ts`).
- **Rule (the actor is never the cookie):** a session's actor is `session:` and the first 8 hex characters of its
  `token_hash` (`adminActor`), never any part of the raw cookie; bearer requests are `management-token`. Rule revisions
  record the same string. A failed login and requests refused by the authentication hook are not recorded, and a
  logout only when it revoked a stored session, so no unauthenticated client can write rows.
- **Why:** a rollback that wrote the row directly would skip the connection guards (link identity is scoped by
  connection, §18), the mapping baselines of legacy links and its own revision; a partial body would silently keep the
  newer templates, filters or schedule; restoring old connections could point a rule with links at another site, and
  restoring `enabled` could switch on a rule an operator turned off. Provider writes cannot be reversed, and an
  operator reading "rollback" expects them to be. The snapshot must be what the handlers read (defaults, preserved
  settings, normalised values), since runs name the version they used. Both tables are never purged and readable with
  the management token: a secret or a cookie fragment there would outlive its rotation, its deletion and every log
  retention.
- **Check:** `src/tests/ruleRevisions.test.ts` (create, update, no-op save and toggle; import and rollback kinds;
  history kept after a delete; a delete of an unreadable row without snapshot; one baseline at the upgrade; the diff;
  runs stamped with the version by both handlers; retention purging neither table), `src/tests/apiRuleRevisions.test.ts`
  (the change note on the revision only, `currentVersion` beside the rule, diffs and paging, a rollback restoring the
  complete configuration and keeping connections, slug and on/off state, every 404/409/400, the save guards and the mapping
  baselines of the stored rule), `src/tests/adminAudit.test.ts` (every non-GET route mapped or read-only; outcomes of
  refused requests; read-only and auth-refused requests not recorded; the session hash prefix, login, logout and a
  failed login; insecure-local mode and the address behind a trusted proxy; filters and paging; no secret in
  `GET /api/audit/admin`, the revisions or either raw table, with plaintext and encrypted storage) and
  `src/tests/schemaMigration.test.ts` (v2 → v3: tables, indexes, `rule_version`, no foreign key, one baseline per rule
  on a rerun).
- **Known remainders:**
  - A deleted rule cannot be restored: the history is readable through the API only (the dashboard's History button
    is on rows of existing rules). Saving a rule again with the same id through `POST /api/integrations` continues its
    numbering with a `CREATE` revision.
  - A rule whose stored row cannot be parsed (§25) cannot be rolled back (409); delete it, or restore the database from
    a backup, as before.
  - `sync_logs` payloads written before this change keep their own `actor` values (`session`, `bearer`,
    `insecure_local` for manual link, unlink and a creation-intent reject); they are not the admin audit actor strings.
  - Actors identify a login or the shared token, not a person: every bearer client is `management-token`, and the IP
    address is informative only (it follows `TRUST_PROXY`).
  - A rollback restores the rule's settings only. It does not check them against provider metadata (a field or status
    that no longer exists is restored as it was), and it does not bring back links, ignored records or connections.
  - Neither table has a retention setting; both grow for the life of the database. A summary can carry details set
    before the handler refused the request (the name and site of a connection whose test failed), and a destination
    update shows `integrationIds` and `includeSystemAlerts` as the update applies them (the body's, else the stored
    ones).
  - A run carries the version read when its handler resolved the rule: entries written earlier in the run, the
    historical migration's own start and finish entries, and log rows written before the upgrade have none. A run's
    `ruleVersion` is that of its newest entry that has one, so of the latest attempt that resolved the rule (a retry
    after a rule change shows the newer version); each entry keeps its own attempt's.
  - Rule changes made while running an earlier version (after a rollback of the software, see CHANGELOG) record no
    revision; the next save compares with the last revision recorded before. Restoring a database backup (§15) also
    brings back the history and audit log as they were then.

## 41. Declarative apply matches by slug, builds from the file alone and saves all or nothing

Config as code (JFSHD-165): `POST /api/integrations/apply`, its dry run and the `sync-hub` CLI on top of them. Routes:
docs/api-reference.md (`POST /api/integrations/apply`, `POST /api/integrations/apply/dry-run`, export and import);
workflow: docs/migration.md (Declarative apply); CLI: docs/tools-and-scripts.md §5; storage: docs/database.md §3.2.

- **Rule (one write path):** `planApply` in `src/routes/api.ts` only reads: it parses the file, matches and builds
  each rule and asks `ruleSaveRefusal` (the guards of `saveRule`, which only read) about every create and every update
  that changes the rule (an update of only its folder and tags, §47, writes no rule). The apply then saves each of
  them with `saveRule` inside one `db.runInTransaction`, with the revision `{ actor:
  actorOf(req), kind: 'APPLY' }`, so the guards run again inside the transaction. A save refused there (a
  `LegacyLinkConflictError`) throws `ApplyRefusedError`, which rolls back every rule of the file and answers the same
  409 as a planned refusal. Never write a rule of an apply any other way, and never save part of a file.
- **Rule (built from the file alone):** each rule is built with `buildIntegrationRule(item, null)`, never with the
  stored rule, so a setting the file leaves out takes the `POST /api/integrations` default instead of keeping the
  stored value, as in a rollback (§40). A rule is `unchanged` when `diffRuleSnapshots(stored, built)` is empty (and the file's `organization`, if any,
  matches the stored folder and tags, §47), so
  `buildIntegrationRule` must keep matching the storage defaults and normalisation of `upsertIntegration` /
  `mapIntegrationRow`: otherwise an applied export shows a phantom update on every diff (the CLI exits 2 on every run)
  while the save records no revision for it.
- **Rule (instance state stays):** an updated rule keeps its id, `createdAt` and `enabled`, and its connections unless
  the file names others. A new rule gets a new id, is created disabled and has only the connections the file names.
  The file's `enabled`, ids, timestamps and connection ids are ignored, so a diff never reports `Enabled` and
  switching a rule on or off never makes the file stale.
- **Rule (a connection name resolves to exactly one connection):** `jiraConnectionName` / `freshConnectionName` are
  matched exactly against `getConnectionSummaries()` (plain columns, nothing decrypted), within the connection type.
  No match or several matches is the rule's error (`No Jira connection is named "X"`, `2 Jira connections are named
  "X"; give them distinct names`). Never fall back to the first match, ignore letter case or take a connection of the
  other type. The export writes the names from the same summaries, and native import ignores them.
- **Rule (the slug is identity):** `integrations.slug` has the partial unique index `idx_integrations_slug`, and
  `ruleSaveRefusal` refuses a slug another rule has (409), so every save path answers before the index would throw.
  What is not a configuration change keeps it: a rollback keeps the current slug (like its connections), an external
  import keeps the slug of the rule it replaces, and the dashboard's Duplicate drops it. Native import keeps the
  file's slugs but refuses one repeated in the file (400) and one a stored rule has (409): it always creates rules, so
  it must never take over an existing identity. A slug is never lowercased (uppercase is a 400), so a file and an
  instance cannot disagree on case.
- **Rule (the dry run is a separate read-only route):** `POST /api/integrations/apply/dry-run` runs the same
  `planApply`, answers the same 409 and never writes. It is in `READ_ONLY_POSTS`, so it records no admin audit row. Do
  not turn it into a `?dryRun=true` flag of the audited route: a CI diff on every pull request would fill
  `admin_audit_logs`, which is never purged.
- **Rule (nothing beyond the file's rules, nothing remote):** apply never deletes a rule missing from the file, never
  changes on/off state and never calls Jira or Freshworks. The CLI (`src/cli/configCli.ts`) is only a client of the
  export and apply routes: no database access, so no second process on the database.
- **Rule (the CLI never hands the token on):** the token comes only from `MANAGEMENT_API_TOKEN`, never from an
  argument; the URL must be http(s) without credentials; axios follows no redirect (`maxRedirects: 0`), so a redirect
  cannot carry the bearer token to another host; a transport failure prints only its error code.
- **Rule (the CLI sends only to the API it names):** a URL with a query or fragment is refused, and the base URL is
  origin and path (an empty `?` or `#` is dropped, a path prefix behind a proxy is kept): axios appends `/api/...`
  after a `?` or `#`, so an address copied from the dashboard (`/#integrations`) would send the request to `/`. A
  file that is not a JSON object is refused before any request: axios refuses to send a number or `true` (which reads
  as a network error) and sends a string, `false` or `null` as a form (HTTP 415, an audited apply). A `200` that is not
  an export or an apply result (a sign-in or proxy page) is an error that names the URL as the likely cause, and
  export writes nothing.
- **Why:** import always creates rules, so an export could not update another instance, and ids differ between
  instances while names are edited, so neither can match rules. A file whose omitted settings fell back to stored
  values could never remove a setting, and the result would depend on the target's history (as for a rollback, §40).
  Saving rule by rule would leave half a configuration after a refused rule. Connection ids are instance-specific, so
  the file names connections, and a name matching two connections would assign one of them by chance. On/off state
  stays with the instance because enabling is an operational decision taken after review there: a new rule from Git
  could otherwise start polling and creating records at once, and a rule removed from the file must not take its links
  with it. The dry run is a separate route because the admin audit log is never purged (§40).
- **Check:** `src/tests/integrationTransfer.test.ts` (export with the slug and connection names, never ids; import
  keeping a free slug and refusing a taken or repeated one; the slug of `POST /api/integrations`; apply creating
  disabled rules with connections by name and `APPLY` revisions after a dry run that saved nothing; a repeated apply
  changing nothing; an update keeping id, creation time, on/off state, connections and links; a setting the file omits
  taking its default; an export applied to its own instance unchanged; unknown or ambiguous connection names; the
  connection guards; an unreadable connection and an unreadable stored rule with fixed texts; malformed files; a save
  refused inside the transaction rolling back every rule), `src/tests/configCli.test.ts` (a deterministic export;
  export, diff, apply and diff again; a refused apply; HTTP errors and a wrong token never printed; `--url`; no
  redirect followed; file and argument mistakes, JSON that is not an object; a URL with credentials, a query or a
  fragment, an empty `?` or `#`, a path prefix; a `200` that is not an export or an apply result),
  `src/tests/adminAudit.test.ts` (the apply
  audited with its counts, saved ids or refused slugs; the dry run never), `src/tests/apiRuleRevisions.test.ts` (a
  rollback keeping the current slug), `src/tests/ruleRevisions.test.ts` (the `APPLY` summaries) and
  `src/tests/schemaMigration.test.ts` (the column and the partial unique index on an existing database).
- **Known remainders:**
  - The dry run cannot foresee a `LegacyLinkConflictError`, which only the save raises; the apply then answers 409 and
    saves nothing.
  - The plan can go stale between a dry run and the apply. The apply plans again and runs every guard inside its
    transaction, so it never saves on a stale plan, but its result can differ from the reviewed diff.
  - Rules removed from the file stay on the instance (there is no prune), and on/off state is not managed by the file.
  - Site-specific ids in mappings (custom field ids, Jira account ids, Freshworks agent, workspace, group and department ids,
    status names) are copied as they are; nothing checks them against the target's metadata.
  - A rule row whose configuration cannot be parsed (§25) is left out of the export, as before, and blocks an apply of
    its slug with a fixed error until it is deleted.
  - The body is limited by Fastify's default of 1 MiB, like import; a larger file answers 413.
  - Connection names are not unique by constraint; two connections of a type with the same name block every rule of a
    file that names them, until one is renamed.
  - A top-level key the schema does not know is ignored, as in `POST /api/integrations`, so a misspelt setting takes
    its default; the diff shows it only when the stored value differs.
  - There is no read-only token: the dry run needs the full management token, so a CI job that can plan can also
    apply. The GitHub Actions example in docs/migration.md keeps the token in an environment with required reviewers
    for both jobs and says why.

## 42. Overlapping rules have no precedence; the rule list order is display order only

Several enabled rules can match one new record (the same Jira project and issue type, or Freshworks routing fields a
ticket satisfies for more than one rule). Behaviour: docs/sync-engine.md §2; list order: docs/database.md
(`integrations.created_at`).

- **Rule (no precedence):** every sync job names its rule (polling, manual sync, migration, resync), and the handlers
  route an unlinked record only within that rule. The first job that creates the counterpart links the record. The
  other rules' jobs then find the link and skip it (`already linked under another integration`), or skip it as a
  duplicate through a sibling connection to the same site (§18). Jobs of two rules that run at once share the record
  lock, so one is postponed (§35). Never build a precedence on the order of `getAllIntegrations()`. The handlers'
  `integrations.find(...)` over all rules runs only for an event without `integrationId`, which no production path
  sends. `POST /api/sync/manual` without `integrationId` answers 400 when several rules match instead of choosing one.
- **Rule (list order):** `listIntegrations` orders by `created_at DESC, rowid`. `created_at` has whole seconds, and
  `rowid` keeps rules created in the same second in creation order. Apply and import save in file order, so an export
  applied to another instance lists in the same order there. A `rowid DESC` tiebreak would reverse same-second rules
  on every export → apply round trip. `getIntegrationsUsingConnection` (a connection's `usedBy`, the 409 of its
  delete) uses the same order. Tests that create rules one after another must pin `created_at` when they
  assert this order (docs/testing-playbook.md, rule 4).
- **Rule (routing check):** the routing check shows overlaps for one record. It never names a winner and orders the
  rules by outcome, enabled state and name, never by the list order.
- **Why:** JFSHD-167 asked whether rule order needed a tiebreak because tests assumed one. The handlers' `find` made
  the list order look like a precedence between rules; it is not one.
- **Known remainder:** the Jira poller queues a changed issue for every rule of its project, so a rule that lost the
  record keeps getting a job for each change, which ends in a polling skip without a log entry. The Freshworks poller
  does not queue a ticket linked under another rule on the same connection.
- **Check:** `src/tests/overlappingRules.test.ts` (both directions, a concurrent run, same-second list order) and the
  export order in `src/tests/configCli.test.ts`.

## 43. An option one Freshworks product lacks is refused at the save and in the client

Freshservice and Freshdesk share one client and one pair of handlers, and most of that code has no platform branch.
The 2026-12-14 audit of the differences is docs/freshdesk-parity-audit.md.

- **Rule (rule options):** Freshdesk has no ticket tasks, no departments and no workspaces (JFSHD-190); Freshservice tickets have no company or
  product. `assertFreshRuleOptionsSupported` (`freshClient.ts`) refuses an enabled rule on a Freshdesk connection that has
  `subtaskSync.enabled`, `freshDepartmentId` or `freshWorkspaceId`, and one on a Freshservice connection that has `freshCompanyId` or
  `freshProductId` (JFSHD-199), in any direction. `ruleSaveRefusal` calls it, so a save, a rollback, a declarative apply and its
  dry run all refuse, and the external import calls it too. A disabled rule can keep them, like the ticket type
  check, so an import or a file written for Freshservice still lands and is repaired before it is enabled.
- **Rule (Freshdesk company):** `freshCompanyId` only selects incoming tickets (discovery, the handler, rule preview, the
  default migration query). Never send it: Freshdesk answers 400 to a `company_id` the requester does not belong to, on
  create and on update (checked on an Enterprise plan), and the requester of a ticket created from Jira is the service agent unless the
  rule maps one. `freshProductId` is both matched and sent, like the group.
- **Rule (editor):** the rule editor hides the department picker, the workspace select, the sub-task card and the bypass-mandatory-fields checkbox for a Freshdesk connection, and the
  company and product pickers for any other. `wizardPayload` sends sub-task sync and the bypass of mandatory fields off and the department and workspace unset on
  Freshdesk, and the company and product unset on Freshservice, without changing the form. Opening a stored
  rule and saving it repairs it; switching back to a Freshservice connection before saving sends what was entered.
- **Rule (templates):** a rule template may name its products (`platforms` in `ruleTemplates.ts`); the editor offers
  it only for a connection of one of them (`wizardRuleTemplates`), and every template while no connection is chosen.
  On a Freshdesk connection `applyRuleTemplate` sets the template's ticket type only when the connection's ticket
  types include it, in the catalogue's spelling, because Freshdesk types are the account's own.
- **Rule (client):** `FreshClient.createTask`, `updateTask` and `getTasks` throw status 400 on Freshdesk before any
  request, and the client never adds a rule's workspace to a request there (`workspaceParam`, §45; a field mapping
  into `workspace_id` is still sent, see the known remainders below). `filterTickets` refuses a query with `department_id`
  there in the same way, alone or in a longer expression (JFSHD-196), so a dry run or a start of a migration answers 400
  and creates no task. This is the only runtime guard: the engine, manual link, link reconcile and polling have no
  platform check of their own, and none should be added beside it.
- **Rule (connection):** the create and update schemas of a Freshworks connection (`platformMatchesDomain` in
  `bodySchemas.ts`) accept a `*.freshdesk.com` domain only with platform `freshdesk` and a `*.freshservice.com` domain only
  with `freshservice`. An omitted platform is `freshservice`, so it is refused for a Freshdesk domain. Stored
  connections are not checked when read (§25).
- **Why:** a task call on Freshdesk answered 404, which the queue classifies as `NOT_FOUND`: the job failed, the pair
  was flagged as missing remotely and left the linked sweeps, although both records existed. Manual link answered 502
  and a link reconcile linked nothing. A department on a Freshdesk rule matched no new ticket
  (`matchesFreshNewItem` compares it with a `department_id` the ticket never has) and was sent as `department_id` in
  the create. A connection saved with the other product's platform passed its test, which accepts either product's
  answer, and then ran the wrong branches of the client.
- **Known remainders:** a ticket a company rule created from Jira usually has no company or another one, so once its link
  is gone (an unlink without suppression, a restored database) discovery does not take it as a new ticket of the rule, and a
  link reconcile (§15) finds the pair from its Jira issue only. A rule stored before these checks keeps its options until it is saved again. With a
  department it matches no new Freshdesk ticket; the handlers do not ignore the department, because that would widen
  the rule without anyone asking. With sub-task sync the Jira poller still adds `subTaskIssueTypes()` to its JQL and
  each job that reaches a task call fails once with the 400 message. A custom host
  (`ALLOW_CUSTOM_PROVIDER_HOSTS=true`) is not tied to a platform. Field mappings and "Fields on resolve / close" rows are
  only warned about by the rule editor (JFSHD-201), never refused, so a rule saved through the API, an import or a declarative apply gets no
  warning. Such a name (a Freshservice-only `category`, `sub_category`, `item_category`, `urgency`, `impact`, `workspace_id`,
  `department_id` or `resolution_notes` on a Freshdesk rule; `company_id` or `product_id` on a Freshservice rule) is still
  sent top-level, because `classifyFreshField` does not know the product, and the provider refuses the whole create or
  update with HTTP 400: `invalid_field`, and `require_feature` for `workspace_id` and `department_id` on the tested Freshdesk
  plan (checked on the sandboxes on 2026-12-18). A Freshservice update that sends `workspace_id` is refused with
  `invalid_value` ("The workspace of a Ticket cannot be changed through the Update action") when it differs from the
  ticket's workspace, and then nothing in that update is applied; the same workspace is accepted and changes nothing. A warning
  and not a refusal, because a refusal would block saving rules that exist today. An update of a
  connection (`PUT /api/connections/:id`) does not look at the enabled rules that use it: a connection moved to the
  other product (platform and domain together; without a confirmation when it has no synchronized records) leaves
  those rules with their options, as it always did with the Service Request ticket type, until each is saved again.
  A template applied before a connection is chosen keeps its ticket type and direction when a Freshdesk connection
  is chosen afterwards (a first assignment clears nothing); the editor's "is not a ticket type" note is then the only
  sign.
- **Check:** `src/tests/connections.test.ts` (rule options per platform and direction, the workspace included; platform against domain on
  create and update; custom hosts), `src/tests/integrationTransfer.test.ts` (apply and its dry run),
  `src/tests/freshClient.test.ts` (no request is made; the error is a fatal `VALIDATION`, not `NOT_FOUND`),
  `src/tests/migrationEngine.test.ts` (a department query on Freshdesk: 400, no task) and
  `src/tests/dashboardFreshRouting.test.ts` (payload and markup); `src/tests/ruleTemplates.test.ts` and
  `src/tests/dashboardRuleTemplates.test.ts` (templates per product); `src/tests/dashboardWizardDraft.test.ts` (the editor
  warnings for fields the product lacks, and that the dashboard passes the connection's platform).

## 44. Attachment size limits count the files of one note; an oversized file is skipped once

A file over a size limit can never be delivered, and a pass that retries it fails again on every sweep. Before JFSHD-192
such a file failed its attachment step on every pass, and a new Jira comment with an inline image over a limit was not
delivered at all, text included. docs/freshdesk-parity-audit.md (F7, F20) assumed a limit per ticket; the live check
below found a limit per note.

- **Provider facts (measured live on the sandbox accounts on 2026-12-17 with throwaway tickets):** the limit counts all
  files of one note (conversation), including the files already on it when a multipart `PUT` appends more. It is not per
  ticket: 100 MB spread over several notes fitted on one ticket.

  | Side | Limit of one note | Refusal |
  |---|---|---|
  | Freshservice | 40 MB (exactly 40 MiB was accepted, 40.004 MiB refused) | `POST` and `PUT`: HTTP 400 `{"description":"Validation failed","errors":[{"field":"attachments","message":"Total attachment(s) size is 41 MB, it should not exceed 40 MB","code":"invalid_size"}]}` |
  | Freshdesk | The documentation says 20 MB; the tested account enforced 25 MB (24 MB accepted, 41 MB refused) | The same HTTP 400 with `invalid_size` ("should not exceed 25 MB"). About 100 MB and more is refused by nginx with HTTP 413 and an HTML body |
  | Jira Cloud | Set per site | Documented as HTTP 413; not measured |

- **Rule (own cap):** Sync Hub's download cap is 25 MiB (`MAX_BYTES` in `attachmentDownloader.ts`), shared by both
  providers and both directions. It is below the Freshservice note limit of 40 MB, so a Jira or Freshservice file over
  25 MiB is never copied although a Freshservice note would take it. There is one message for it, `Attachment exceeds
  size limit (25 MB)`. `assertAttachmentSize(size)` throws it from provider metadata before any request, and the
  download throws it when a body is over the cap. axios' own `maxContentLength` abort must stay translated into this
  error: it used to be rethrown as `Attachment download failed`, so the size was never visible.
- **Rule (detection):** `isAttachmentTooLarge(err)` is true for that error, for HTTP 413, and for HTTP 400 whose
  `errors[]` has the code `invalid_size`. New transfer code must use it and must not compare messages or statuses of its
  own.
- **Rule (a single file that cannot fit):** a standalone attachment in either direction (`syncJiraAttachmentsToFresh`,
  `syncFreshAttachmentsToJira`) and a Jira description image (`transferJiraAttachmentToFresh` then returns null; the
  `[Image: X]` placeholder stays) are skipped through `skipOversized` (`attachmentSync.ts`): one `SKIPPED`
  `SYNC_ATTACHMENTS` log and a one-sided `synced_attachments` row whose `file_hash` is `oversize:jira:<id>` or
  `oversize:fresh:<id>`. Later passes find the row, so they neither try the file nor log it again, and the job does not
  fail. A Freshworks inline image over a limit that has no attachment id is recorded as `oversize:image:<key>`.
- **Rule (a comment image refused with its note):** in the create branch of `syncJiraCommentsToFresh` all files go with
  the note, as before. When one is over the cap or Freshworks answers 400, 413 or 422, the note is posted again as text
  only, and the comment is processed once more in the same run through the edit branch, which appends the images one by
  one to that note (`updateNote`). Those that fit are embedded. Each refused image keeps its placeholder with one
  `SKIPPED` `SYNC_COMMENTS` log. **No ledger row is written there**: a row would make `isAttachmentSynced` true and stop
  the standalone attachment pass, which can still deliver that file in a private note of its own. 401, 403, 429 and 5xx
  still fail the comment. The edit branch treats an image over the download cap like a refused upload (placeholder
  kept). A crash after the text-only `POST` is recovered through the note marker and continues the same way.
- **Rule (binding the files of a text-first note):** never bind a file of such a note by "it is the only file on the
  note": it can belong to another image of the comment, or an agent added it. `synced_comments.inline_media_complete`
  carries the difference. `0` means the files were sent with the new note, and only then may the recovery
  (`remember()` in the edit branch of `commentSync.ts`) bind files found on it. A text-first note, and every note whose
  images go through the edit branch, has `NULL` until it is finished: each image is bound by its own reserved upload.
  A reservation left by an upload of unknown outcome is cleared when the standalone pass delivered the image meanwhile.
- **Rule (a text-first note is not an edited note):** the edit branch stops when the note differs from the markup we
  sent, so that a retry never overwrites an agent's edit. Both products change that markup: quotes are stored decoded,
  links get `rel="noreferrer"`, `<br/>` becomes `<br>` (verified live 2026-12-17). `equivalentFreshNoteBodies` must
  know every such rewrite, or a retry leaves the images out without a log. The pass that follows in the same run skips
  the comparison (`textFirst`).
- **Rule (Freshworks to Jira inline images):** with `omitRejected` (the comment path and the three description call
  sites of `freshToJira.ts`, see §6) an image over a limit becomes `[Image omitted]` instead of failing the comment or
  keeping `pendingJiraDescription`, which blocks the pair. `registry.oversized` writes one `SKIPPED`
  `SYNC_ATTACHMENTS` log per image, with the ticket id and the trigger of the run, and `registry.isOversized` keeps a
  later edit or resync from downloading and uploading the recorded image again. Only a key that names one image counts
  there: a Freshworks id, a `data-id` or an unsigned URL. The omitted key is recorded as for a policy-rejected image, so
  `restoreOmittedImages` puts the original tag back on a Jira to Freshworks write (§6). Such an image can be an
  attachment of the ticket with a signed `src` that expires, so its tag gets the attachment page URL instead (§3).
- **Rule (`oversize:` rows are not deliveries):** `getSyncedFreshAttachmentIds` leaves them out. A reader that takes
  such a row for a copy would tie an image to a file that was never sent.
- **Why:** a limit that is not known to the code looks like a transient error, so the same file failed the step on every
  pass and, for a comment, the text was lost with the image. The limit is on the note, so a refused request says nothing
  about the other files of the comment, and they are tried one by one.
- **Check:** write a new transfer so that an over-limit file ends in `skipOversized` or a placeholder, never in a thrown
  error; the unit tests use fakes, so the limits themselves need a live check (throwaway ticket, a file of 41 MB).
- **Known remainders:**
  - A skipped file is not tried again after a limit is raised, until its ledger row is deleted:
    `DELETE FROM synced_attachments WHERE file_hash LIKE 'oversize:%'` (add a `sync_link_id` condition to retry one
    pair).
  - A comment image that was refused is copied as a file of its own only with `syncAttachments` on.
  - A file between 25 and 40 MB on Freshservice stays uncopied: raising the cap raises the memory held per queue slot
    (§35, `QUEUE_CONCURRENCY` buffers).
  - Uploads and downloads keep their 30 second timeout; a file that fits the limit but is slow can still fail on it.
  - The Jira HTTP 413 was not measured. Jira may also answer it when the issue has reached its attachment limit; the
    file is then skipped for good as well, and its ledger row has to be deleted once the issue has room.
  - Two description images without `data-id` whose URLs differ only in the signature share one `omittedImageKey` (§3).
    When one is over a limit and the other is not, a later Jira edit puts the wrong one of the two back. An image with
    such a key is also transferred again (and refused again) on every edit, because its row may belong to the other one.
  - Other markup changes by Freshworks, such as an attribute not listed above, still look like an agent's edit to a retry
    in a later run.
- **Tests:** `freshInlineImages.test.ts`, `sideEffectRecovery.test.ts`, `attachmentDownloader.test.ts`,
  `inlineMediaComments.test.ts`, `descriptionRejectedImages.test.ts`, `descriptionInlineImages.test.ts` in
  `src/tests`.

## 45. A Freshservice request without workspace_id covers only the primary workspace

A Freshservice account can have several workspaces. Until JFSHD-190 the client never sent `workspace_id`, so discovery,
the default migration listing, the Freshworks pass of link reconcile, the creation-marker scan and the field, status,
type and group catalogues of the rule editor covered only the primary workspace. A ticket in another workspace created
no Jira issue, with no error and no log entry (docs/freshdesk-parity-audit.md, F17).

- **Rule (decision):** a rule has an optional `freshWorkspaceId`, a positive integer, for a Freshservice connection only.
  One rule reads one workspace. Unset means the primary workspace, with the requests a rule sent before the
  setting existed. An account with several workspaces needs one rule per workspace.
- **Rule (never `workspace_id=0`):** the provider reference documents `0` as "all workspaces", and it looks like the
  way to cover an account with one rule. Do not use it. Checked live on 2026-12-17 on a Freshservice sandbox with one
  workspace (id 2, 7 tickets): `GET /tickets` gave 7 tickets without `workspace_id`, 7 with `workspace_id=2` and HTTP
  200 with an **empty list** with `workspace_id=0` (the empty list with both agents); so `0` would silently stop
  discovery on such an account, the failure this entry exists to remove. On 2026-12-18, after two more workspaces had
  been added to the same sandbox (IT 2 primary, HR 3, General 4), `workspace_id=0` returned 12 tickets for the sync
  agent: by count the 10 IT and HR tickets it could list plus the two just created, and none of General's 4, where it
  has no role (the run logged counts, not each ticket's workspace); once the agent had a role in General it returned
  16, the tickets of all three plus the two new ones. So the same sandbox answered differently with one
  workspace and with three, and one rule over several workspaces would also mix their ticket types and groups (see the
  catalogues rule). `GET /ticket_form_fields?workspace_id=0`
  returns only the global fields. `FreshClient.workspaceParam` is the one place that builds the parameter: it sends it
  only for a positive id on Freshservice, never `0` and never on Freshdesk.
- **Rule (unknown or forbidden workspace):** `GET /tickets?workspace_id=<unknown>` answers HTTP 403 `access_denied`,
  never an empty list. So does a workspace that exists but in which the agent has no role, on `/tickets` and
  `/ticket_form_fields`, although `GET /workspaces` lists it (seen on 2026-12-18 for the sync agent and General;
  `/groups` answered 403 too, but this agent gets 403 from `/groups` in its own workspace as well). Discovery of such a rule stores `HTTP 403 Authentication/Permission Denied: You are not authorized to
  perform this action.` as its polling error, logs `FRESH_TO_JIRA discovery failed; checkpoint retained` and keeps the
  checkpoint; it does not fail silently. The editor's catalogue calls read the same 403 as "no permission" and give an
  empty list (§33), so its field and group lists for that workspace are empty and its ticket type list shows only the
  Freshservice fallback (Incident, Service Request), with no message (known remainder below).
- **Rule (filter query form):** on the one-workspace sandbox (2026-12-17) `GET /tickets/filter?query=...&workspace_id=N`
  answered HTTP 400 `invalid_field`, although the reference documents the parameter; after the two workspaces were added
  (2026-12-18) the same request with `workspace_id=3` answered 200 with HR tickets only (ticket 24; ticket A, created
  seconds before, was not yet in it). The same sandbox refused the parameter with one workspace and took it with three,
  so the workspace goes inside the query instead, which worked on both: `"(<query>) AND workspace_id:N"`,
  and an unknown workspace there is HTTP 400. Without either the filter lists the primary workspace only.
  `filterTickets` removes the surrounding quotes of the operator's query first and wraps it in parentheses, so a query
  with `OR` keeps its meaning (checked live with `priority:1 OR priority:2`). The default listing takes `workspace_id=N`
  as a URL parameter.
- **Rule (a department is a filter query, JFSHD-196):** never send `department_id` to `GET /tickets`: it answers HTTP 400
  `invalid_field`, so until JFSHD-196 the default migration and dry run of every rule with a department failed.
  `filterTickets` sends `department_id:N` to `/tickets/filter` instead, with the workspace inside the query like any other
  expression. Checked live on 2026-12-22: the query, also with `AND workspace_id:N`, returned exactly the tickets of the
  department that the full listing showed, each with its `department_id`, and a `total`. The provider reference does not
  list `department_id` among the filter fields, so `ticketsInMigrationScope` still checks each ticket; if the provider
  drops the field, the request fails with HTTP 400 and the migration with it, never with a wider scope.
- **Rule (one workspace everywhere):** every read and write of one rule must use the same workspace, or the pieces
  disagree and the failure is silent. Discovery, the Freshworks pass of reconcile, the migration listing and both
  creation-marker scans list it (`getUpdatedTickets` with `workspaceId`, `filterTickets` with `workspaceId`); a new
  ticket is matched on `ticket.workspace_id` (`matchesFreshNewItem`, so manual sync, migration and preview of an unlinked
  ticket of another workspace are skipped with a reason, as for group and department); a ticket created from Jira gets
  `workspace_id: N`; the field types and timed date fields the mapping core reads come from
  `ticket_form_fields?workspace_id=N`, and the legacy `ticket_fields` the client tries after a 404 gets the same
  parameter (on the sandbox that endpoint does not exist: 404 without a workspace, 403 or 400 with one). A rule that lists workspace 3 but creates in the primary workspace does not
  see later changes of its own tickets, and a scan of the wrong workspace cannot find a lost creation, which then waits
  for the operator (§28).
- **Rule (creation):** a field mapping into `workspace_id` still wins over the rule's value on create, as before. The
  automatic recovery scan looks in the workspace the ticket would be created in (`freshCreateWorkspace` in
  `ruleMapping.ts`: the mapping, else the rule), because `createTicket` sends that one. This also holds for a rule that
  only maps `workspace_id`: before JFSHD-190 its scan read the primary workspace and could not find the ticket. The operator's reject scan
  (`creationIntentService.ts`) uses the rule's workspace only, and as before never proves absence on Freshservice (§28);
  its text is "Sync Hub reads one Freshservice workspace at a time, so a scan without a match is not proof that no ticket
  has the marker". An update never sends the rule's workspace: the provider changes `workspace_id` only through its move
  operation (`PUT /tickets/N/move_workspace`). `PUT /tickets/N` with another `workspace_id` answers HTTP 400 `The
  workspace of a Ticket cannot be changed through the Update action. Use the Move action instead.` (2026-12-18).
- **Rule (catalogues):** `GET /api/fresh/metadata` takes an optional `workspaceId` (HTTP 400 `workspaceId must be a
  positive integer` otherwise) and reads the fields and groups of that workspace (groups are defined per workspace;
  agents and departments per account). It also returns `workspaces`, the raw items of `GET /api/v2/workspaces`
  (`[]` on Freshdesk and on a 403/404). The client caches the groups and the ticket field types per workspace, so the
  lists of two workspaces never share an entry (§33). `POST /api/integrations/auto-map` takes `freshWorkspaceId` for the
  same reason. Seen on 2026-12-18: each workspace has its own groups, custom fields and ticket types (IT: Incident,
  Service Request, Major Incident; HR: Case; General: Request), and a new workspace has only the global fields;
  statuses were the same in all three. Without `workspace_id` the catalogue has the custom fields of the primary
  workspace but the ticket types of all three workspaces plus `Query` and `Issue`, which none of them lists. In the
  editor the **Freshservice Workspace** select
  (`wizard-fresh-workspace`) clears the group when the workspace changes, because the group belongs to the old
  workspace, reloads the lists and drops an answer that arrives for another workspace (§19). It keeps the ticket type,
  which may exist in both workspaces; when the new workspace lacks it, the existing note `"<type>" is not a ticket type
  on this Freshservice` shows (`wizardFreshTicketTypeUnavailable`).
- **Rule (Freshdesk):** Freshdesk has no workspaces. An enabled rule with a workspace on a Freshdesk connection is
  refused (`Freshdesk has no workspaces; clear the Freshservice workspace of this rule`, §43), and the client never
  adds the rule's workspace there (`workspaceParam`); a field mapping into `workspace_id` on a Freshdesk rule is still
  sent and rejected (§43).
- **Why:** `workspace_id` without a value is read as the primary workspace, which is right for an account with one
  workspace and wrong for one with several. The choice was between a rule setting and `workspace_id=0`; `0` returned
  an empty list while the sandbox had one workspace and, with three, the tickets of several workspaces at once (live
  checks above), and a setting keeps the one-rule-one-place model of group, department, company and product. The
  provider reference says that on Freshservice for MSPs a workspace is a client, so an automatic "all workspaces" would
  also mix clients in one rule.
- **Known remainders:**
  - A linked ticket moved to another workspace is no longer listed by discovery and is found only by the linked-record
    sweeps (§12). The move changes the ticket's `updated_at`, so an unlinked ticket moved into a rule's workspace was
    discovered at the next pass like a new one, as it matched the rule's new-ticket filters (seen on 2026-12-18).
  - A rule without a workspace on a multi-workspace account still reads only the primary workspace. The editor says so
    (the empty option reads `Primary workspace (<name>)`), but a rule saved through the API or a configuration file
    gets no warning.
  - Changing a rule's workspace backfills nothing: discovery goes on from the rule's checkpoint, and older tickets of
    the new workspace need Bulk Migration. Tickets already linked stay linked whatever their workspace.
  - A field mapping into `workspace_id` can create tickets outside the rule's workspace. Their later changes are not
    listed by discovery, and only the linked-record sweeps see them. The editor offers no list of workspace ids for such
    a mapping.
  - A creation made before the rule's workspace was changed is not found by the recovery scan, which looks in the new
    workspace, and stays for the operator (resolve it with the record, §28).
  - For an agent that may not list workspaces (`workspaces` is `[]`) the editor's select offers only the empty option and
    the stored id; the API and a configuration file still accept any id.
  - A rule without a workspace lists and creates in the primary workspace but does not check a ticket's workspace
    (`matchesFreshNewItem`), as before: a manual sync, or a migration query such as `workspace_id:3`, can take a ticket of
    another workspace, whose later changes only the linked-record sweeps see.
  - A workspace the agent cannot access answers 403 on the listing: the rule's polling shows an error, and the
    migration of such a rule fails. The editor still offers a workspace in which the agent has no role, because
    `GET /workspaces` lists every workspace of the account, and shows empty field and group lists for it and only the
    Freshservice fallback ticket types (Incident, Service Request), with no message. Give the agent a role in the
    workspace.
  - Ticket types belong to a workspace. A type kept across a workspace change (flagged in the editor, see the
    catalogues rule) or set through the API or a configuration file may not exist in the rule's workspace: no new
    ticket then matches the rule. A create from Jira is not refused for it, because a Freshservice create never sends
    `type`: the ticket gets the type Freshservice assigns in that workspace (a create without `type` into HR succeeded on
    2026-12-18). Without a workspace the editor offers the ticket types of all workspaces and more, although the rule
    reads only the primary one.
  - A Jira-to-Freshservice field mapping into `workspace_id` is also sent on update, unless its `syncOnUpdate` is off,
    when its Jira source changes or a sync is forced. A value other than the ticket's workspace answers HTTP 400 (`Use
    the Move action instead`, seen for a plain `PUT`), and that pair's update fails. Make such a mapping create-only.
  - `/tickets/filter` reads a search index that lags: for about 10 seconds after a ticket was created its answers with and
    without that ticket alternated (seen live on 2026-12-22, a dry run counted it and the run right after it read an empty
    page and ended `COMPLETED` with 0 items). Tickets already indexed were in every answer. A migration can miss a ticket
    created seconds before it; discovery finds that one, because it reads the listing. A live check that creates its own
    ticket waits until several answers in a row have it.
  - Whether `/tickets/filter` returns tickets created more than 30 days ago is not checked live: the sandbox has none. The
    provider reference names no such limit for it, and the listing needs `updated_since` to include them. This holds for a
    department query as for every typed one; compare the dry-run total with the count in Freshservice before a large run.
- **Rule (routing check, JFSHD-168):** a ticket outside the primary workspace passes the routing of a rule without a
  workspace, but polling never lists it. The check reports that as a failed `DISCOVERY` step, so the rule is not shown
  as matching. When the workspaces cannot be listed (`getWorkspaces` also answers an empty list on 403 and 404), the step is
  `UNKNOWN` and the rule still counts as matching, so an open question never hides an overlap.
- **Check:** `src/tests/freshClient.test.ts` (the parameter on every listing, `AND workspace_id:N` inside a query with
  and without quotes, never `0`, nothing on Freshdesk, the cache per workspace, `getWorkspaces`),
  `src/tests/polling.test.ts` (discovery), `src/tests/migrationEngine.test.ts` (listing and dry run),
  `src/tests/reconcileLinksEngine.test.ts` (the Freshworks pass), `src/tests/creationRecovery.test.ts` and
  `src/tests/creationIntentApi.test.ts` (both scans and the reject text), `src/tests/freshRouting.test.ts` and
  `src/tests/rulePreview.test.ts` (matching and the skip reason), `src/tests/jiraFreshservice.test.ts` (create),
  `src/tests/freshResolveFields.test.ts` and `src/tests/typedJiraFieldSync.test.ts` (catalogues of the rule's
  workspace), `src/tests/connections.test.ts` (the metadata route, auto-map, the Freshdesk refusal),
  `src/tests/dashboardFreshRouting.test.ts` and `src/tests/dashboardWizardGuard.test.ts` (the select, the stale answers,
  the payload), `src/tests/dashboardTopologyLayout.test.ts` (the map label and endpoint id) and
  `src/tests/browser/dashboardSmoke.test.ts`. A change that touches a request to a Freshservice list needs a live check
  on an account with more than one workspace, which the unit tests with mocks cannot give; the sandbox has three since
  2026-12-18. The check of that day ran a rule on HR, then one on General, with sweeps off. Each time a ticket
  created without `workspace_id` landed in the primary workspace; the listing without the parameter missed the ticket
  of the rule's workspace, and the listing of that workspace had it but not the IT one; discovery created a Jira issue
  for that ticket only; an edit of it reached Jira through discovery; an issue created in Jira became a ticket of the
  rule's workspace; two more passes wrote nothing; the creation-marker scan found a ticket of the workspace only with
  the workspace; and the migration dry run, also with an `OR` query, listed tickets of the workspace only.

## 46. The Queue explains a waiting job from the worker's own gates; a deferral never writes last_error

The Queue page explains each `PENDING` job (JFSHD-175): its rule, tier, what holds it now, its last deferral, its last
real error and the earliest time the worker may claim it. Before, a deferral wrote its text into `last_error`.

- **Rule:** the holds come from `LIVE_HOLD_SQL`, `STORED_HOLD_SQL` and `READY_SQL` in `src/db/database.ts`: one
  definition for the per-row flags and for the `hold` filter of `GET /api/queue`, so a filter and a row never disagree.
  The live gates are read once per listing through the worker's own predicates: `queueGates.ts` (a rule's connection
  problem, the rate-limited connections), `isWithinSchedule` (§37), `readMaintenance` (§23) and
  `QueueWorker.runningDedupKeys()`. Do not write a second copy of a gate for the explanation. A deferral writes
  `deferral_reason`, `deferred_at` and `scheduled_by` (a kind: `SCHEDULE`, `RATE_LIMIT`, `CONNECTION`, `RECORD_BUSY`;
  `RETRY` for a failed attempt's delay) and gives back the attempt; `last_error` holds real errors only (a failed
  attempt, a corrupt payload, crash recovery), also for a 429 inside a run (its classified text is the deferral
  reason). `notBefore` is a lower bound, never a promise. The explanation only reads: no provider call, no way around a
  gate (§22–24, §29), and no Retry or Dismiss on a `PENDING` job.
- **Why:** deferral text in `last_error` made a schedule wait look like a failure, hid the real error after a
  deferral, and made the first-authentication-rejection alert check (`isAuthErrorMessage(job.lastError)`) alert again
  after a deferral between two failures. A second copy of the gate logic would drift from the worker.
- **Check:** `src/tests/queuePendingWait.test.ts` (the agreement test between `?hold=K` and `wait.holds`, and the
  acceptance scenarios), the queue worker suites (`queueConnectionDeferral.test.ts`, `queueConcurrency.test.ts`,
  `queueRetryPolicy.test.ts`) that assert the deferral columns, and
  `src/tests/dashboardQueueWait.test.ts`.
- **Known remainders:**
  - A `RESYNC_LINK` job of a pair with a pending Jira transition or post-create step runs its check under the schedule
    (`RESYNC_CHECKS`); the Queue treats it as a scheduled job only once the schedule has deferred it (`scheduled_by`
    `SCHEDULE`), until another cause sets its `scheduled_at`.
  - Jobs queued before the upgrade keep an earlier deferral text in `last_error` until they run again, and a future
    `scheduled_at` without `scheduled_by` shows as `DELAY`.
  - Rate-limit pauses live in memory (§20): after a restart a parked job shows `RATE_LIMIT` until its parked
    `scheduled_at`, without connection names.
  - A record held by something other than a queue job with the same dedup key (a migration item, a handler lock, a
    `POLL_SYNC` against a `RESYNC_LINK` of the same pair, which have different dedup keys) shows as `RECORD_BUSY` only
    after the job meets it.
  - `notBefore` accounts for the rule's next working window but not for gates met later (a new 429, a busy record), so
    it is a lower bound.
  - A disabled rule's job shows no schedule hold: the handler skips it before the schedule, so it completes without
    syncing when claimed, after the connection and rate-limit gates. Other skips the handler makes before the schedule
    (a direction, project or issue type the rule does not sync, an ignored record, a record linked under another rule)
    still show the schedule hold, and the job completes when it is claimed.
  - A connection that can be read (§25) but cannot build a client (a hand-edited row with an invalid `cloudId`) shows no
    `CONNECTION` hold: `ruleConnectionProblem` names only missing and unreadable connections, and the worker sends any
    other client error down the retry path, so it shows as the job's last error after its first attempt.
  - A job whose payload cannot be parsed is explained from its `integration_id` column; the claim fails it
    (`Corrupt job payload`).
  - `ready` means due with no hold; with two or more slots the background cap (§35) can keep a ready `RESYNC` or
    `SWEEP` job waiting while a slot is idle.
  - A 429 inside a run is recorded as a deferral (its classified text in `deferral_reason`), not as the last error.

## 47. Rule folders and tags organize the Sync rules page only

Folders and rule tags (JFSHD-179). Routes: docs/api-reference.md (`GET /api/integrations`,
`PUT /api/integrations/:id/organization`, `POST /api/rule-folders`, `PUT` and `DELETE /api/rule-folders/:id`, export,
import, apply); storage: docs/database.md (`integrations.folder_id`, `integrations.org_tags`, `rule_folders`);
behaviour: docs/configuration.md §3.15; dashboard: docs/ui-design.md and §19 above.

- **Rule (beside the rule, never on it):** a rule's folder and tags live in the `rule_folders` table and the columns
  `integrations.folder_id` and `integrations.org_tags`, which `mapIntegrationRow` and `upsertIntegration` never read or
  write. They are not part of `IntegrationRule`, so a rule save keeps them, a revision snapshot (§40) never holds them,
  `diffRuleSnapshots` never compares them, and polling, the queue, the handlers and the mapping signatures cannot read
  them. `GET /api/integrations` returns them beside the rules (`folders`, `organization`), like `summary`, because the
  dashboard posts a rule row back as it is. Never add them to `IntegrationRule`, `RULE_FIELD_LABELS` or a job payload.
- **Rule (organizing writes nothing else):** `setRuleOrganization`, `renameRuleFolder` and `deleteRuleFolder` change
  only those two columns and `rule_folders`: never a rule's configuration, `updated_at`, revisions, queue jobs,
  `polling_state`, links, `created_at` or `rowid` (the list order, §42). `PUT /api/integrations/:id/organization`
  therefore runs none of the guards of `saveRule`, also files a rule whose row cannot be read (§25), and records no
  revision. The admin audit log records every change (`integration.organize`, `rule_folder.create`,
  `rule_folder.rename`, `rule_folder.delete`, `organizationChanged` on `integration.save`; folders and tags an import or
  an apply sets are in its `integration.import` or `integration.apply` entry). Which of two
  overlapping rules owns a record (§42) never depends on a folder.
- **Rule (one normalization):** `src/services/config/ruleOrganization.ts` normalizes for the API and the dashboard: a
  folder name is trimmed with runs of white space as one space, keeps its letter case, has 1–64 characters and is unique
  without regard to case (`rule_folders.name_key`); a tag is normalized the same way and lower-cased, has 1–32
  characters and no comma, and a rule has each tag once, sorted by code point, at most 20. The dashboard imports these
  functions; never write a second copy. The Dockerfile's `web` stage copies this one file (§26), so it imports nothing
  but types from `src/types`; a new import from elsewhere under `src` breaks the image build.
- **Rule (files name folders; a missing key keeps):** the export writes `organization: { folder: <name> | null, tags }`
  for every rule. Import sets it, finding a folder by name without regard to case or creating it; a file without
  `organization` imports the rule without folder and tags. Apply with `organization` sets exactly that, creating a
  missing folder and matching an existing one without regard to case (a case difference is no change); apply of a file
  without it (an older export) keeps the stored folder and tags, as it keeps the connections a file does not name (§41).
  Folder and tag differences are appended to an item's `changes` (`organization.folder`, `organization.tags`), so the
  CLI diff is never stale; an update that changes only them calls no `saveRule`, gets no save guards and records no
  revision.
- **Rule (what keeps, copies or removes them):** a rollback never changes them (no snapshot has them); an external
  import keeps those of a rule it replaces (the upsert leaves the columns alone); deleting a rule removes them with its
  row; deleting a folder moves its rules to No folder in one transaction and keeps their tags. The dashboard's Duplicate
  copies them and a new rule starts in the selected folder, both through the `organization` key of
  `POST /api/integrations`, which is stored in the rule's transaction and never on the rule; without the key the stored
  ones stay, so a toggle that posts the row back changes nothing.
- **Rule (not access control, not provider labels):** folders, tags and the page's filters only change what the Sync
  rules page shows; every administrator still sees and changes every rule with the same token. Rule tags are not Jira
  labels or Freshworks tags and are never sent to either: keep their names (`organization`, "Rule tags", `org_tags`)
  apart from `labelTagFilter` and the labels ⟷ tags merge (§36).
- **Why:** as rule settings, a move would be a rule save: a revision for each rule of a deleted folder, a rollback that
  files a rule back into an old (perhaps deleted) folder, an apply of an older file that clears every folder, and save
  guards (an unreadable connection, a running reconcile) refusing a move that changes nothing the sync reads. Kept out
  of `IntegrationRule`, "organizing changes nothing the sync reads" holds by construction instead of by checking every
  reader.
- **Check:** `src/tests/ruleOrganization.test.ts` (normalization; the folder routes; the organization route, also on an
  unreadable row; `POST /api/integrations` with and without `organization`; two overlapping rules organized with their
  rule rows, `updated_at`, list order, jobs, checkpoints, links and revisions unchanged), `src/tests/integrationTransfer.test.ts`
  (export, import and apply with and without `organization`; the dry run's changes; an organization-only update without
  revision or guards; an export applied to its own instance unchanged), `src/tests/schemaMigration.test.ts` (the table
  and columns on an existing database, no schema version change), `src/tests/adminAudit.test.ts` (the four routes),
  `src/tests/apiRuleRevisions.test.ts` (a rollback keeps them), `src/tests/apiMigrationLinks.test.ts` (an external
  import keeps them) and `src/tests/dashboardRuleOrganization.test.ts` (counts, filters, Clear filters, a reload
  without a chosen folder, the editor's body, Duplicate, the toggle's body).
- **Known remainders:**
  - The last write wins: the organization route and the rule editor replace a rule's whole folder and tag list, so an
    editor saved after someone moved the same rule from the list puts back the folder it opened with, as for any rule
    setting.
  - One level of folders, no bulk move, and no rename or delete of a tag across rules (remove it from each rule).
  - Apply creates the folders a file names, so a misspelt name creates a new folder (the dry run shows the name); a
    folder left empty stays until it is deleted.
  - An `org_tags` value that is not a JSON array (a hand-edited row) reads as no tags, and its elements that are not
    strings are dropped.
  - Letter case is compared by `toLowerCase` (then NFC), not by full Unicode case folding: `Straße` and `STRASSE` are two
    folder names and two tags.
  - The page's folder and tag filters, like its other filters, are not saved across reloads or in the URL.

## 48. Debug traces observe an execution; they never change it

Debug traces (PR 1, 2 and 3 of 3: roots and HTTP, decision detail, then resource passes, lock holders and the record context). Routes: docs/api-reference.md (`GET /api/traces`, `GET /api/traces/:id`,
`GET /api/traces/:id/download`, `GET /api/traces/export`, `GET`/`POST /api/settings/trace-retention`); storage:
docs/database.md (the trace file); behaviour: docs/sync-engine.md (Debug traces); dashboard: docs/ui-design.md and §19.

- **Rule (observe only):** tracing never changes, delays or fails an execution. Every method of `TraceSession`
  (`src/services/trace/traceContext.ts`) catches its own errors; call sites use `currentTrace()?.debug|info|warn|error`
  and build their data only inside `if (trace)`, so nothing is computed outside a session; trace code adds no `await`
  between existing steps (the polling cycle keeps every `isActive` check and its enqueue or checkpoint write in one
  synchronous stretch, JFSHD-147) and creates no promise without `.catch`; the flush is synchronous (`gzipSync` and one
  transaction). The provider interceptors (`installClientInterceptors`, `src/services/trace/httpTrace.ts`) always return
  the config or response and reject the same error object (classification reads `err.response` and
  `err.connectionId`), and an unpaced client keeps a synchronous request interceptor, so it dispatches as before.
- **Rule (one session per execution, its own context):** a session lives in its own `AsyncLocalStorage`, never in
  `LogRun` (`withLogRun` joins an active run and keeps its direction, so a worker-level log run would drop the
  handler's). Roots always start a new session with `storage.run`, never `enterWith`: `runTraced` for a queue job
  execution (`QueueWorker.runJob`) and a polling cycle that passed the due and schedule checks; `ensureTraced` in
  `SyncEngine.handleJiraEvent`, `handleFreshEvent` and `resyncLink` joins the job's session and is a root for a
  historical-migration item. Slots and polling timers are armed outside every session. A timer, socket or cached
  promise created inside an execution keeps its session after the end: an ended session drops writes and releases its
  buffers, and `ensureTraced` inside an ended session runs untraced (a job the watchdog gave up on writes no orphan
  trace). The watchdog flushes its job as `TIMEOUT` before `terminate()`; the `exit` hook
  (`installTraceExitFlush`) flushes every open session as `INTERRUPTED`, so the drain timeout and the fatal handlers
  keep the trace worth reading.
- **Rule (what never goes in):** `src/services/trace/traceSanitize.ts`. Raw strings go through `sanitizeTraceText`:
  the values of credential names in `"name": "value"` pairs with any quote (literal, an HTML entity from an ADF → HTML
  conversion, backslash-escaped; unbounded values; numbers too); credential headers written as text, decided per
  header (`Authorization` after a known scheme or a token-like word, so "Authorization: pending manager approval"
  stays; `Cookie` only with `name=value` pairs; `x-api-key` and the like when token-like), never past `<` or the line;
  Atlassian API tokens (`ATATT3…`) anywhere; `curl -u` credentials; URL userinfo up to the last `@` (any scheme,
  protocol-relative, escaped slashes, percent-encoded or nested); quoted assignments (`password='…'`,
  `export JIRA_API_TOKEN="…"`); the values of credential and signature parameters (`SIGNATURE_PARAM` in
  `src/services/http/signedUrl.ts`, shared with inline media matching, and the trace's own names) wherever a separator
  introduces them, also as an HTML entity, a JSON escape or percent-encoded up to five times, after white space (a form
  body), with an encoded or indexed name, nested in another parameter's value; and `Bearer`/`Basic` credentials in
  prose (`Basic` only for base64 of `user:secret`, so "Basic SharePoint access" stays). `key=` counts only with a value
  of 16+ characters (Jira issue and property keys stay), and signing metadata (`Expires`, `X-Amz-Date`, …) stays to
  show whether a link expired. Object keys and pair names are compared in any spelling and by ending
  (`clientSecret`, `client_secret`; `cf_temporary_password`, `JIRA_API_TOKEN`, but not a bare `token` ending:
  `nextPageToken` stays; `isSecretKey`, also `x-amz-*`); a compound name redacts strings and numbers only (a
  `hasPassword` flag stays). Name/value structures (HAR, Postman) and `[name, value]` tuples with a credential name lose
  the value. Keys themselves are sanitized, and two keys that differed only by a secret keep both values (` (2)`).
  Buffers, streams and `form-data` bodies become placeholders; axios errors keep an allowlist without `config`, request
  or headers; data too large for a line is walked again with tighter caps, so a stored line is always structured.
  Messages and reasons are flattened before they are sanitized (a header split over lines meets its value). Sanitizing
  is idempotent.
  **Never run `sanitizeTraceText` over serialized JSON** (escapes such as `\n` hide word boundaries and a pair can
  reach across lines): stored lines and reasons are re-sanitized on the way out (`sanitizeTraceValue` and
  `sanitizeTraceText` in `TraceStore.get` and `list`, which the viewer, the download and the export read), so a trace
  written before a rule existed gets it; the export sanitizes its header and context strings one by one and the rule snapshot structurally. HTTP lines
  carry the path and parameters, never `baseURL` or request headers (response bodies still name the gateway's cloud id
  in their `self` links: an identifier, not a credential); downloads log the host only, never the URL, `Location` or
  the body; the Jira media lookup logs no URL. Interceptors are installed only on provider client instances, never on
  the global `axios`: alert webhooks post through it with the secret in the URL path. Fixed reasons only for unreadable
  rows (§25). A decision line shows the value of a field whose name is a credential name as `[redacted]`
  (`traceFieldValue`, `src/services/trace/traceValues.ts`), as the key-based redaction would: its values sit under neutral
  keys (`raw`, `value`, `current`, `candidates`) and in its text, where `isSecretKey` cannot see the name; a Jira field id
  mapped from such a field counts as one (`traceFieldName`, which compares names without `fields.`/`custom_fields.`/
  `customFields.` prefixes, property paths and case, with `title`, `summary` and `subject` as one field), and so do a
  summary, description, subject, priority, assignee or status a mapping fills from one and a trigger-filter condition on
  such a Jira id; write lines redact them with `redactMappedSecretFields`. Names alone miss the places a value is
  repeated under another name (a Jira system field, a transition target, a message), so the handlers also register
  the values of those fields with the session when they read the source record and the link snapshots
  (`TraceSession.addSecretValues`, from `traceJiraSource`, `traceFreshSource` and `traceLink` with the rule's
  mappings): every later line, its data, its keys and the reason have each occurrence replaced by `[redacted]`,
  case-insensitively, before the cap, including HTTP bodies. Credential keys, name/value pairs and tuples are
  classified by their original names, and whole strings are sanitized before registered values are replaced: a
  registered word such as `signature` would otherwise hide the name in `X-Amz-Signature` and expose the signed value.
  A value shorter than 8 characters normally matches a whole token. For digits, the whole string or number must
  match, so a PIN `1234` leaves ticket `41234` visible. Two cases need the mapping as well as the raw value.
  The create builders register the entire rendered secret title for exact matching (`TraceSession.addSecretTitle`).
  Otherwise the HTTP request line can expose a PIN after a prefix or a short value joined to an underscore.
  A secret mapped to Jira status or assignee is also registered after value mapping. The trace masks a short PIN
  as a standalone argument delimited by quotes, whitespace or string boundaries, including the unquoted status
  in an unavailable-transition error. This leaves dates and keys such as `IT-2026` intact. The source dump
  replaces each such field that holds a value as a whole, on a private copy (numbers, short strings and ADF never
  depend on matching by value). Empty fields stay empty. Source fields and filter conditions use their own
  product's end of each mapping only (`traceFieldName` with a side): `cf_temporary_password → summary` makes the Jira
  summary secret, not the Freshworks subject. The mappings are those of the event's rule and of the link's owner (also
  a link found by the Jira issue id after a move), because an overlapping rule can skip the record after the dump and
  a skipped run keeps its DEBUG lines. Check: `traceContext.test.ts` (name collisions, numbers, tokens, ADF),
  `traceJiraToFresh.test.ts` and `traceFreshToJira.test.ts` (overlapping jobs, a changed Jira key, subject filters,
  rendered titles through the HTTP interceptor, assignee resolution and available or unavailable transitions).
  A text is sanitized in full before it is cut (`traceValue`, `traceText`) and a description difference takes its
  windows from both texts sanitized in full (`describeTextDifference`): a window or a cut inside a long credential
  (a signed URL's `X-Amz-Signature`) would leave its name outside, and the stored line is only sanitized afterwards.
  Personal data and the pairing and creation markers are kept on purpose: a trace or an exported file is as
  sensitive as the tickets it shows, readable with the management token only and served with `cache-control: no-store`.
- **Rule (a reason comes from the decision):** a reason written to a trace is produced by the helper that makes the
  decision, never by a second copy of its logic. Each decision helper has a sibling that returns the detail, and the
  decision delegates to it: `locateFieldValue` / `extractFieldValue`, `findValueMappingEntry` / `applyValueMapping`,
  `explain*` / `resolve*` (status, priority, users), `evaluateCondition` / `matchesCondition`,
  `findAllowedMatch` / `findAllowed`, `snapshotFieldChanges` / `firstFieldChange` / `fieldsChangedSince`,
  `changedMappingSignatureKeys`, `compareJiraField` / `jiraFieldMatches`. The resource passes (PR 3) follow the same
  pairs: `jiraCommentSkipReason` / `copiesJiraComment` and `freshConversationSkipReason` / `copiesFreshConversation`
  (a comment skip reason is `=== null` of the decision), `jiraCommentVisibility` / `isJiraCommentInternal`,
  `renderCommentHeaderWithSource` / `renderCommentHeader`, `freshNoteAuthorWithSource` / `freshNoteAuthor` (where the
  Freshworks author in a header came from, including a forbidden user lookup), `conversationExclusion` (the attachment exclusion of a
  conversation: one function returning the reason or null), `explainFreshDescriptionToWrite` /
  `freshDescriptionToWrite`, `jiraImagesHeldBy` / `jiraHoldsTransferredImages`,
  `transferJiraAttachmentWithOutcome` / `transferJiraAttachmentToFresh`, `findSyncedAttachmentRow` /
  `isAttachmentSynced` (which ledger row a file was skipped for), the outcome `updateJiraTaskFromFresh` returns,
  `jiraSubtaskOffReason` (and
  `jiraSubtaskSettingOffReason`) and `freshTasksOffReason` for the sub-task decisions, and `lockBusyDetail` /
  `lockBusySince` for the lock holder. A copy would show a reason the code did not
  use; a trace object passed through a signature would make rule preview (§10), which shares `ruleMapping.ts` and
  the helpers, produce or need a trace, so the helpers read `currentTrace()` themselves and preview stays untraced.
  Trace-only code in a handler (comparisons, hashes, change lists) runs inside a guard that swallows its errors
  (`traceDetail` in `handlerSteps.ts`, `withTrace` in `freshToJira.ts`), and its arguments are evaluated only with a
  session (`if (trace)`, never an argument computed ahead of a `currentTrace()?.` call). Values in a decision line go
  through `traceValue` (`traceFieldValue` when the line knows the field) and texts through `describeTextDifference`
  (`traceValues.ts`): the source dump already holds the full values. Decisions a no-op must explain are `INFO` (quiet
  rule below), and only those: a line repeated by every linked no-op sweep that explains nothing is `DEBUG`. Trigger
  filters: the result line is `INFO`, the condition and group lines `INFO` only when the set did not match (they explain
  the `SKIPPED` run) and `DEBUG` when it matched. The `Field update decision` line carries, in both directions,
  `{ baseline, write, unchanged, excluded: [{ field, reason }], added? }`, so a no-op still says why a changed field was
  left out. A field the Jira edit screen drops stays pending and is sent again by every later run: only a newly dropped
  one is a `WARN` (a `WARN` keeps every `DEBUG` line), one pending at the start of the run is `INFO`. `fields.written` is
  counted only after the create or update resolved (a rejected write counts none, a recovered creation none);
  `fields.unchanged` and `fields.skipped` at the decision. Phase markers are `DEBUG`. The
  `Summary: …` line is built at the flush from `TraceSession.count` and `phase`, after the size budget and the quiet
  rule, so it is always the last line and is never dropped; counting is part of the session (a closed one ignores
  it) and never throws.
- **Rule (a pass is one line):** the passes over comments, attachments, inline images, sub-tasks and Freshservice tasks
  use `TracePass` (`src/services/trace/tracePass.ts`, from `tracePass(label)`, undefined without a session, called
  with `?.`): every item is counted under a short fixed reason, the pass writes **one `INFO` line** with the counts per
  reason (`pass.end`), and an item gets a `DEBUG` line only when it was acted on or skipped for a reason worth naming
  (`INFO` only for a decision a no-op must explain: a deleted target note, a note whose visibility differs, the
  `oversize:` ledger keys in the pass line's data). A plain "already copied" item has **no line**: a sweep over 50
  unchanged comments writes one line, not 50. The tally is the caller's own and is never passed into a helper: the
  helpers return what they decided (`transferJiraAttachmentWithOutcome` returns the outcome, the pass counts it with
  `traceJiraAttachmentTransfer`), so the code shared with rule preview and migration never needs a pass. A pass
  whose item fails writes its line before the failures are thrown (an image download or upload failure too; another
  throw inside the Freshworks → Jira image pass leaves it without its line, the error itself is traced), and a throw while building an
  item's detail leaves the item counted without a line (`detailOf`, `traceDetail`). Sub-task silent returns of a single-record run
  are `INFO` `[decision] SKIPPED: <reason>` with the `SKIPPED` hint (the run has no pass).
- **Rule (the record context is read-only):** the `# context` block of a trace download or export
  (`src/services/trace/traceRecordContext.ts`, rendered by `renderRecordContext`) only reads. It never claims, retries
  or changes a job and never calls a provider. A job's holds come from the Queue page's own SQL (`queueHoldColumns` /
  `queueListRow` in `database.ts`, shared with `listQueueJobs`, read through `listQueueJobsByKeys`) and `explainWait`
  (§46), never a second definition. A link is shown only through the `linkRow` / `linkSideState` whitelists (§13), so
  no snapshot field beyond them and no secret reaches the file. An unreadable rule or connection shows its fixed
  reason (§25). Lookups are by record, link, rule or job id on an index (§27: `idx_queue_dedup`, the primary key, the
  unique link and ignored-record indexes), every list is capped at `TRACE_CONTEXT_MAX_ITEMS` (20) with a count of the
  rest, and every string is sanitized one by one, as the export's header and context are. It appears only with a
  `record` or `runId` filter (and in a single-trace download); a failure to build it gives one fixed line and never
  fails the download.
- **Rule (no trace there):** rule preview (§10), API routes (connection tests, catalogues, manual link, Poll Now,
  creation-intent resolution) and alerts never run inside a session; never open one there. Code the dashboard bundles
  (`scheduleHelper.ts`, `fieldMapping.ts`, `triggerFilterText.ts`, `statusPriorityRules.ts`, `contentVisibility.ts`, `ruleOrganization.ts`, `src/types`) never imports `traceContext.ts`
  (`node:async_hooks` breaks the web build and the image's `web` stage, §26).
- **Rule (a separate file, never in a backup):** the store (`src/db/traceStore.ts`) is `<db base>.traces.db` next to
  the main database (`data/sync.traces.db`), mode 0600, opened by `server.ts` after the main database. It is not
  migrated: a file of another schema version, or a corrupt one, is deleted and created again; any other failure to
  open it turns tracing off for the process (health shows it; sync is unaffected). Backups copy only the main file, so
  never move trace tables into it, and never name the file `sync-*.db` (the backup glob).
- **Rule (retention, size and noise):** traces are kept `traceHours`, the traces of failed executions
  `max(traceHours, failedTraceDays)` (`trace_retention`, `traceRetention` in `src/db/retention.ts`); above `maxMb` the
  oldest non-failed traces are evicted first. Failed means `FAILED`, `RETRY`, `TIMEOUT`, `INTERRUPTED`, a `FAILED`
  sync_logs entry or a failed polling cycle; a failed trace marks the earlier traces of its run failed, never later
  ones. `DEFERRED` is not failed (§46): the worker's gates, the schedule, `RecordBusyError` and a rate limit inside a
  run end `DEFERRED`, and identical consecutive deferrals of a run that did nothing (no remote write, no WARN or ERROR) are
  stored once with `repeat_count`; a deferral after a write keeps its own trace. An execution
  that ends `NO_CHANGE` or `DEFERRED` without a remote write and without a WARN or ERROR line keeps its INFO lines only
  (linked sweeps make most runs no-ops), so decisions a no-op must explain are written at INFO. A `SKIPPED` execution
  keeps its DEBUG lines: the source record it read explains the skip (a live check of a filtered issue showed only the
  filter text without it).
- **Rule (bounded reads):** `TraceStore.list` walks one indexed equality (record through `trace_records`, run,
  rule, failed) or rowid windows, checks the other filters inside the walk and stops at `TRACE_SCAN_BUDGET` with a
  cursor, as §27 requires of the sync log; a short page with a cursor is not the end. `from` becomes a rowid bound
  through the flush order (`started_at + duration_ms`), not `started_at` (a long execution flushes after a later
  short one), and `to` bounds the walk at `to` plus the longest stored execution; the bounds read `MIN`/`MAX(rowid)`
  as two subqueries and the failed propagation names `idx_traces_run` (`INDEXED BY`): without statistics SQLite would
  scan. The size cap is set from the settings right after the open, so no size check evicts against a default. The export pages the list, yields between pages and stops at `TRACE_EXPORT_MAX_TRACES` /
  `TRACE_EXPORT_MAX_RAW_BYTES`. `trace_records` holds a run's records and a polling cycle's discovered and dropped ids,
  never sweep ids; a reference the execution moves away from (a re-keyed Jira issue) stays among its records.
- **Why:** a trace exists to be read after something went wrong, so it must survive the failure (watchdog, exit) and
  must never be the failure. Its content is the tickets' own content and the requests that carried it, so it may not
  leak what the tickets do not: credentials, capability URLs, files. Traces are many (every no-op sweep run) and
  short-lived: in the main database they would enter every backup in plaintext and grow a file that never shrinks.
- **Check:** `src/tests/traceContext.test.ts` (roots, joins, ended sessions, timers, concurrency, budget, quiet rule,
  outcomes, exit flush), `src/tests/traceSanitize.test.ts` (keys, URLs in text and HTML, tokens, binaries, errors,
  caps), `src/tests/traceHttp.test.ts` (lines, bodies, summaries, errors rejected unchanged, streams untouched,
  multipart, pacing, no global interceptors), `src/tests/traceStore.test.ts` (file, mode, recreate, disabled store,
  coalescing, propagation, paging and budget, purge and eviction), `src/tests/traceRetention.test.ts`,
  `src/tests/traceWorker.test.ts` (one trace per execution, deferrals, retry, failure, timeout, no leak into the next
  job), `src/tests/tracePolling.test.ts` (cycles, drops, outcomes), `src/tests/traceHandlers.test.ts` (handler lines,
  no-op, validation errors, nothing without a session), `src/tests/apiTraces.test.ts` (routes, export, no credential in
  a file, retention settings and audit) and `src/tests/dashboardTraces.test.ts`. The decision detail (PR 2):
  `src/tests/traceMapping.test.ts` (per-mapping lines, value-mapping hits and misses, skip reasons, pass summary,
  post-mappers, status, priority and user `via`, a 100-mapping rule inside the budget, rule preview and its route
  opening no session; each decision equal to a copy of the earlier code),
  `src/tests/traceFilters.test.ts` (every condition and group, candidates, scope sets, the evaluation equal to
  `matchesTriggerFilters` and a `WARN` when it is not, a handler run a filter refuses),
  `src/tests/traceShaping.test.ts` (Jira field shaping, allowed-value matches, edit and create screen metadata from
  cache, read or unreadable, the creation marker search), `src/tests/traceTransitions.test.ts` (available, candidate
  and chosen transitions, required fields, fields not on the screen, no transition, pending path, post-create resume),
  `src/tests/traceRecovery.test.ts` (creation recovery and side-effect branches, marker scans, review flag, failed side
  effects), `src/tests/traceJiraToFresh.test.ts` and `src/tests/traceFreshToJira.test.ts` (handler runs end to end:
  checksum, signatures, LAST_WINS, change detection, the update decision, exclusions, write baselines, the summary and
  phase order, a traced run equal to an untraced one),
  `src/tests/traceSnapshotHelpers.test.ts` (the change helpers equal to their earlier logic),
  `src/tests/traceValues.test.ts` (compact values, text differences by hash and offset, credential-named fields
  by name and last segment, never throwing); the end-to-end case of a `cf_temporary_password` mapping and filter in
  `traceFreshToJira.test.ts` checks that no line of a create and an update holds its value. The resource passes, lock
  holders and record context (PR 3): `src/tests/traceComments.test.ts` (one pass line per direction, every skip and
  copy reason, 50 unchanged comments as one line, the missing service account id, deleted and edited target notes, a
  no-op keeping only its pass line, a failed item counted before the throw, the comment predicates equal to their
  earlier logic), `src/tests/traceAttachments.test.ts` (attachment, description and inline-image passes: ledger
  `oversize:` rows and a no-op sweep's one INFO line, internal-comment references and own uploads, the conversation
  exclusions, policy rejections, the description predicates, `jiraHoldsTransferredImages` equal to its sibling,
  image placeholders and registry hits, a traced pass equal to an untraced one), `src/tests/traceSubtasks.test.ts` (sub-task and Freshservice task passes, the rule-off lines, the silent
  returns and pending markers, a traced run equal to an untraced one), `src/tests/traceWorker.test.ts` (`scheduled by` in the header, the busy
  deferral's holder run and trace or "released after this run read the record", the rate-limit delay source),
  `src/tests/tracePolling.test.ts` (the first-cycle line only on the first cycle that runs, also for a state an
  earlier scan created outside the schedule, and in the no-connection trace) and `src/tests/apiTraces.test.ts` (the record context by record, by run and in a single
  download, a record without a trace, unreadable rule and connection reasons, no context without a filter, the
  indexed lookups).
- **Known remainders:**
  - Text redaction is pattern-based: a credential value that itself contains a raw or encoded separator is redacted
    only up to it; a webhook URL with its secret in the path (Slack, Discord) inside ticket content, an unquoted object
    literal (`{ token: 'x' }`), proprietary link encodings (Proofpoint) and a short all-lowercase Bearer token outside
    an explicit header are kept. Structured data is redacted by key, which covers request and response bodies.
  - A provider call shared through an in-flight cache (`MetadataListCache`) is traced in the execution that started
    it; another execution that awaits it shows no HTTP line for it.
  - A trace appears when its execution ends: a hung job shows up at its watchdog, and a process killed without an
    `exit` event (SIGKILL, out of memory) loses the open traces.
  - Polling skips that run every second (not due, outside the schedule, a site's rate-limit pause, maintenance) and
    jobs that are never claimed leave no trace. A file filtered by that record now explains such a record through its
    record context (gates, schedule, polling state, queue job with its holds), but the skipped cycle itself still
    has no trace.
  - Manual sync jobs carry no dedup key, so the record context does not list them.
  - The `Images (Freshworks → Jira)` pass label does not tell the images of a description from those of a comment;
    the line's data names the image by position, provider attachment id and size.
  - A polling-cycle trace download has no record context (a cycle has no single record or run), and a lock holder is
    named only while the engine remembers it: a lock taken outside a run or a trace shows `held by another run`.
  - Freshdesk "no tasks" is not worded by the sub-task code: a rule refuses task options on Freshdesk (§43), so the
    sub-task passes never run there and no line says why.
  - A rule with very many mappings whose values are lists with value mappings can make a Freshworks → Jira run
    approach the head budget (768 KB): the mapping pass may run two or three times in one run, and each pass writes
    one line per mapping. Measured worst case: about 300 KB per pass with 100
    list mappings; typical: about 0.5 KB per mapping. Past the budget the middle is dropped with its marker (WARN and
    ERROR lines and the summary stay).
  - Successful GETs log their size only; the handlers log the records they read.
  - Redaction by value starts when the record is read. It registers up to 200 source and mapped values per session
    plus rendered secret titles, and examines up to 1,000 ADF nodes through depth 32 for repeated text. Outside the
    title and system field cases above, values under 4 characters, transformed values and numbers under 8 digits
    inside longer text rely on redaction by field name. A shaping skip reason that names the rejected value (`"x" is not a number`)
    stays in the Activity log entry as the handler records it; the trace redacts it, its `[sync log]` line too.
  - After a database restore the trace file stays; an export prints a rule revision only when it is not newer than the
    trace.

## 49. A status matrix edit re-sends only the pairs whose own mapping changed

- **Rule (what is recorded):** every baseline status, priority and assignee carries what the rule mapped it to when it was
  last sent or changed: `statusMapping`, `priorityMapping` and `assigneeMapping` `{ of, to }` (`EntityFieldSnapshot`,
  `src/types/index.ts`), in the direction that reads that side (a Jira value → its Freshworks value, a Freshworks value →
  its Jira value). `to` is the target of the status row, priority row or user mapping, else what an update would use
  without one: the keyword guess, the fallback, or `null` for none (never the status creation default; also `null` for a
  Jira user without a user mapping while `autoMapByEmail` is on, because only a lookup knows the agent). A field without a
  value records nothing. The mappings are in no checksum or change comparison (like `statusCategory`).
- **Rule (what an edit re-sends):** an edit of the status rows, the priority rows or `userSync` (the `@status`,
  `@priority` and `@assignee` signatures) still opens the unchanged-checksum gate, but it re-sends a value only in the
  direction where a **row** (status row, priority row or user mapping) now maps the recorded value to something else
  (`valueMappingReplay`, `src/services/sync/linkSnapshots.ts`). A value without a row is never re-sent by an edit: the
  guess, a fallback and an e-mail match (`autoMapByEmail`, or a mapping's `jiraEmail` with another account id) apply only
  on creation, when the value itself changes and on forced runs or pending fields. Removing a status row therefore writes
  no status and no `SKIPPED` entry (§50): the status did not change. A field mapping that owns the target keeps its own
  signature logic. A forced write (`RESYNC_LINK`: rule Resync and Resync this pair, `resyncLink` sets `forceFieldSync`)
  still writes the values; Manual sync and the Push of Synced issues (`POST /api/sync/manual`) do not force them.
- **Rule (what stays recorded):** while no row maps a value, its recorded mapping changes only with the value or when the
  value is sent (a Resync in a direction without rows sends the guess or fallback). A run that does not send it
  (`keepValueMapping` in both handlers) keeps the recorded one, although it stores a new baseline, and the
  unchanged-checksum branch only records a missing one. A value that a row maps takes the row's mapping in every run that
  compares the fields: the other direction may have recorded it with rows that were rolled back before this side ran, and
  a later edit of any other row would then send it. `recordJiraWrite` / `recordFreshWrite` keep it when the value they
  write equals the recorded one, so a no-op write does not cancel the other direction's pending replay. Every writer of a
  baseline status, priority or assignee records the mapping (`withValueMappings`).
- **Why:** any edit used to re-send the values of every linked pair in both directions, in queue order. A ticket Closed (5)
  next to a Done issue became Resolved (4), and pairs whose values differ on purpose got the other side's. Re-sending a
  value without a row would do the same: with a row `P1` ⟷ `3` changed to `P1` ⟷ `4`, a Freshworks → Jira run finds no row
  for the recorded `3` and would write the guess `High` over `P1` first, and a changed fallback agent would take tickets
  from agents who have no Jira user. If a run that sends nothing recorded the mapping of now, a row removed and restored
  later (a rollback) would look changed and overwrite such values, and a new row equal to the guess would never be sent.
- **Upgrade:** a link saved by an earlier version gets the missing mappings from its next run with an unchanged checksum, or
  from `initializeMappingSignatures` before the next save of its rule that changes a mapping (per field, only where that
  field's signature equals the stored rule's: a differing one means a replay is already pending). Until then any edit
  re-sends the value if a row maps it. A save that keeps every mapping signature (a new name, on or off, the schedule)
  reads no link (JFSHD-227): what would be recorded depends on nothing else, so the next edit still records the same.
- **Check:** `src/tests/statusMatrixReplay.test.ts` (status), `src/tests/priorityUserReplay.test.ts` (priority and
  assignee).
- **Known remainders:**
  - A pair whose statuses already differ gets one side's status re-sent when an edit remaps that side's recorded status
    (for example a status a creation wrote by a keyword guess; since JFSHD-214 an update of a rule with status rows guesses nothing, §50).
  - Forced writes (rule Resync, Resync this pair) overwrite as before.
  - A user matched only by e-mail counts as having no row: adding a user mapping that names the same agent re-sends the
    assignee once, and editing the agent of a mapping that matches only by its `jiraEmail` re-sends nothing.
  - Removing a row or user mapping, or changing a fallback user or `autoMapByEmail`, reaches an existing pair only through
    a real change of the value or a Resync.
  - When one edit remaps both sides of a pair whose values differ, the direction that runs first decides.
  - A row edited while its status is held (`unsyncedStatus`, §50) counts as sent, although the hold kept it from being
    written. If the edit is rolled back and the hold ends without a status change (the rule made one-way), the restored row
    is sent over the status the hold kept.
  - The rows' mapping is recorded also while a field mapping owns the status, priority or assignee. Removing that field mapping
    applies the rows to an existing pair only through a real change or a Resync, unless the same edit also changes the
    target of its value's row.
  - On a link without a recorded mapping (saved by an earlier version, with an edit still pending), a write of the same
    value by one direction records the current mapping and so ends the other direction's pending replay.

## 50. With status rows, an update leaves a status without its own row alone

- **Rule:** `hasStatusRowsFor(rule, direction)` (`statusPriorityRules.ts`, re-exported by `statusPriorityMapping.ts`) is true when the rule has any status row
  whose direction is not the opposite one. When it is true, an **update** in that direction leaves a status without its
  own row unchanged: no Freshworks status write (Jira → Freshworks, no keyword guess) and no Jira transition
  (Freshworks → Jira, no To Do / In Progress / Done fallback). The other fields still sync. A direction without rows
  keeps the guess or fallback. A **creation** is unchanged: creation default, row, keyword guess (Jira → Freshworks);
  row, then the `2`–`5` fallback (Freshworks → Jira), also in the post-create resume and in an explicit
  creation-recovery resume of a creation whose initial status is pending. There is no "ignored statuses" list.
- **Rule:** one `SKIPPED` entry per status change (not per edit of the rows) says why: `Freshworks status of #<id> left unchanged: Jira status "<name>" of
  <key> has no Jira → Freshworks row in the status matrix` and `Jira status of <key> left unchanged: Freshworks status
  <code> of ticket #<id> has no Freshworks → Jira row in the status matrix`. It is written after the link save and
  before the run's summary entry, so it is the run headline in Activity logs. It reports the status rows' decision only:
  a rule without rows, or a field mapping that owns the status, writes none, and a run whose post-create resume already
  applied the creation status writes none. The baseline takes the new status, so sweeps neither retry nor log again.
- **Rule:** the rule preview and the editor use the same decision (`ruleMapping.ts`, §10; the warnings of §32): the
  preview says `Not written: status (… has no … row …; the … status stays as it is)`.
- **Why:** with a matrix the operator chose which statuses sync. The guess and the fallback wrote statuses nobody
  mapped (Freshworks Closed moved Jira to Done with the default rows; a custom Jira status became Open), and under
  JFSHD-215 a status the matrix never mapped could not be told from one it did.
- **Rule (`unsyncedStatus`, JFSHD-214):** a status of one side that a run deliberately did not carry to the other side
  (no row, or no Jira transition) is recorded in `SyncLinkMetadata.unsyncedStatus { side, status }`. It is set only when
  the skip comes from a real status change of that side, a resumed path or a full sync without baseline, never from a
  forced run, a pending field or a status row edit (so the JFSHD-215 replay the other way is not held back by a skip the
  edit itself caused). While that side's baseline status equals it, the other direction treats it like a status held by
  `pendingJiraTransition`: Jira → Freshworks (`jiraStatusHeld`) writes the Jira status only when it really changed since
  the baseline, never for `forceFieldSync` or a row edit (and not at all in a full sync of a link without a Jira baseline),
  and Freshworks → Jira moves Jira only on a real change of the
  ticket's status. Rule Resync and Resync this pair (forced) keep forcing the other fields but never write a status over
  one left alone on purpose, whichever side they pick. A run that writes the status or finds the pair in step clears it;
  a later real skip replaces it. It is not pending work (`pendingWork`, §12): the pair still counts as active or closed
  by its statuses. A real status change on the other side still overwrites (a change, not a forced write).
  - **Scope.** The Freshworks → Jira hold needs a rule that syncs Jira → Freshworks; a marker of a side the rule no
    longer syncs from is dropped on the next run of the other direction. Freshworks → Jira holds and records markers
    only for a Jira status the status rows decide; a field mapping into the Jira status keeps its own change detection.
    In Jira → Freshworks, `pendingJiraTransition` and `pendingPostCreate` hold every mapping that copies the Jira status
    (the Freshworks status or a custom-field mirror), as before; a `FRESH` marker holds the default status write and any
    mapping into the Freshworks standard `status`, whatever Jira field it reads, but not a custom-field mirror of the
    Jira status. A suppressed run (`JIRA_WINS`, `FRESH_WINS`, or a `LAST_WINS` conflict) drops a marker whose side's
    current status differs from it, unless the read is stale (a record older than the baseline), which never drops a marker. Both directions decide whether a skip is a real change by the status values (the
    ticket's or the issue's status changed since the baseline, or a resumed path), so a forced run or a row edit that
    comes with a real change still records the marker.
  - **Suppressed resume.** A Freshworks → Jira run whose field sync is suppressed and whose `pendingJiraTransition`
    resume is skipped records the marker and moves the Freshworks baseline status (and its `statusMapping`) to the
    ticket status, so the hold engages and the next run neither tries nor logs the same change again. A post-create
    resume refused in a suppressed run does the same, and so does a `pendingJiraTransition` resume whose ticket moved
    meanwhile to a code the rows leave alone (the baseline status moves only in a suppressed run).
  - **Refused initial status.** A creation, or a post-create resume, whose initial status the workflow refuses records
    `{ side: 'FRESH', status: <the ticket status> }` (not for a status owned by a field mapping). A creation from a code the rows leave alone with no `2`–`5` fallback (a
    custom `6`, for example) records it too.
  - **Entry order.** The Freshworks → Jira status-skip entry is written before the field-shaping entries, so it stays the
    run headline.
- **Why:** a forced run picks a side (`LAST_WINS` the newer record), and our own field write after a skip, or the hops of
  a path that stopped, makes Jira the newer side, so without the marker a Resync wrote the Jira status's mapping over a
  Closed or Resolved ticket.
- **Check:** `src/tests/unmappedStatusSkip.test.ts` (forced runs and Resync with the marker, cleared by a write or a
  step, not set by a forced run or a row edit).
- **Interplay with §49:** a status that changed while it had no row is recorded with `statusMapping.to: null`, so a row
  added for it later re-sends it once, in the direction that reads it. A status whose row is removed keeps what it was last
  sent with: the removal writes no `SKIPPED` entry, and a row added later re-sends it only when it gives another status.
- **Check:** `src/tests/unmappedStatusSkip.test.ts`, `src/tests/statusMatrixReplay.test.ts`,
  `src/tests/dashboardWizardDraft.test.ts` (the editor warnings).
- **Known remainders:**
  - A pair whose statuses diverge on purpose (a ticket Closed without a row, Jira In Progress) is not closed and stays
    in the active sweep (§12); those sweeps write nothing.
  - The rule preview (§10) still shows a status that a forced sync would not write while the marker holds it; this is
    deliberately not mirrored (§10).
  - Sub-task transitions (`subtaskSync.ts`) still fail the run with `No Jira transition to status …` (§29).

## 51. Freshservice checks its business rules on every update of a resolved or closed ticket

- **Rule:** the rule's resolve settings (`freshResolveFields`, `freshBypassMandatoryOnResolve`) apply to a Jira →
  Freshworks field update that leaves the ticket Resolved (4) or Closed (5), decided by `leavesFreshTicketClosed`
  (`freshResolveFields.ts`): the update sets that status, or it sets none and the ticket is there now. An update that sets
  another status reopens the ticket and gets neither. Do not test only the status in the payload.
- **Rule:** the ticket's status comes from a read of the ticket, never from the link's baseline, which is behind while a
  Freshworks change is not synced yet. The ticket is read for this only when the rule has one of the settings, the update
  sets no status and the run has not read it (`targetFreshTicket`).
- **Rule:** the settings only accompany an update that already writes something. A run with nothing to write stays without
  a write, so a sweep never fills the note of a closed ticket on its own.
- **Rule:** only `4` and `5` count, as on the closing update; a custom code in `freshClosedStatuses` only places the pair
  in a sweep group (§12).
- **Why:** checked on the Freshservice sandbox on 2026-12-21 (JFSHD-218) with a business rule that requires a resolution
  note in `4` and `5`: `{ subject }` for such a ticket without a note is answered 400 `business_rules`, the same request
  with `resolution_notes` or with `bypass_mandatory=true` is accepted, and once the ticket holds a note `{ subject }` alone
  is accepted. `GET /tickets/:id` returns `resolution_notes` (`null` when empty), so an agent's text is seen and kept.
  Before, every Jira edit after the ticket was closed, and Resync of a pair whose closed ticket is held (§50), failed.
- **Known remainders:**
  - Best-effort ticket writes outside the field update send neither setting: the images embedded in a description
    (`descriptionImageSync.ts`), the creation marker cleanup and the ID and link fields (`handlerSteps.ts`), and the Jira
    key a Freshworks → Jira run writes into the ticket (`freshToJira.ts`). For a closed ticket that lacks the required
    field they are refused and logged as a warning, never as a failed job. Once the ticket holds the field, the Jira key
    is written by a later run; the marker cleanup (a 400 is final) and the link field (written once, when the pair is
    linked) are not tried again.
  - A field mapping wins over the fixed text also when its value is empty: a forced run (Resync) that maps an empty Jira
    field into the required field sends it empty, and Freshservice refuses the update. The closing update always did so.
- **Check:** `src/tests/freshResolveFields.test.ts` (4 and 5, with and without resolve fields and bypass, Freshdesk, a
  reopening update, nothing to write, a label merge that changes nothing, only the issue key field) and `src/tests/unmappedStatusSkip.test.ts` (Resync of a held Closed ticket against a
  fake that enforces the business rule).

## 52. Connection diagnostics report only what a read proved

- **Rule:** `connectionDiagnostics.ts` (JFSHD-187) asks through `diagnosticRead` / `diagnosticSearch`, never through the
  catalogue methods, and uses a fallback route only where the sync has one and only for 404 (and 405 for Jira's project
  list and search). A 401, 403, 429 or timeout is the step's result, never hidden behind another route.
- **Rule:** an empty list is `UNCONFIRMED`, not success: the provider answers it both when there is nothing and when the
  account may see nothing. The one exception is the conversations of a listed ticket and the matches of the ticket filter.
- **Rule:** nothing is written, so a write right is `CONFIRMED` only where Jira's `mypermissions` reports it to a site
  URL connection. Freshworks has no read that shows write rights, and the scopes of a scoped Jira token cannot be read:
  both stay `UNCONFIRMED`.
- **Rule:** the Atlassian API gateway also answers 401 for a scope the token lacks, so on it a 401 of the sign-in does not
  stop the run and the text names the scope.
- **Rule:** every text of a result is a constant of the module (with at most the project key, issue type, workspace id,
  permission name and HTTP status). Provider text, `classifySyncError`'s message, records and ids never enter a result.
- **Rule:** a list is asked for as the sync asks: `tickets` with `updated_since` (the plain listing shows recent tickets
  only), `assignableUsers` with the sync's page, because Jira cuts the page of users before it drops those who cannot be
  assigned, so a page of one is often empty for a healthy account.
- **Rule:** a 403 is not always a missing role: `require_feature` is the plan and `account_suspended` the whole account.
- **Rule:** the client's timeout only limits how long the provider is silent, so a run carries an abort signal that ends
  the request in flight at its deadline.
- **Rule:** the server goes on with a run whose panel was closed or changed, so the dashboard keeps **Run checks** blocked
  until that run is answered; a result or an error is shown only for the `updatedAt` and scope it was asked for.
- **Rule:** a 429 goes through `applyRateLimit` once and ends the run's requests; a paused site is not asked at all (§20).
- **Why:** the ordinary client methods turn 403/404 into an empty list or swallow the failure (`listAllPages`,
  `getAssignableUsers`, `getTicketFields`, `testConnection`), so a result built on them would report access that is not
  there.
- **Known remainders:**
  - A read proves the read only. A workflow, an issue security level, a Freshservice business rule or a field rule can
    still refuse one write.
  - Jira answers 404 both for a project that does not exist and for one the account may not browse.
  - The one-run-at-a-time guard is per process (one server process per database).
- **Check:** `src/tests/connectionDiagnostics.test.ts` and `src/tests/apiConnectionDiagnostics.test.ts`.

## 53. A settings check reports only what a catalogue proved

- **Rule:** the settings check (`metadataCheck.ts`, `metadataCheckService.ts`, JFSHD-161; "metadata check" in code)
  reports a finding only against a catalogue that was read. A failed, empty, cut or unexpected read is the state of that
  catalogue (`NOT_CHECKED` or `PARTIAL` with a fixed reason), never a finding. The one failed read that is a finding is a
  404 for the rule's Jira project after the sign-in was accepted.
- **Rule:** the check reads `myself` first. Jira can answer a request with rejected credentials as an anonymous one (404
  for the project, a field list without custom fields), so when that read fails, no Jira catalogue is read. The one
  exception is a 401 on the Atlassian API gateway, which answers it also for a scope the token lacks: the other reads go
  on.
- **Rule:** the check reads through `diagnosticRead`, never through the catalogue methods: they turn a 403 or 404 into an
  empty list, so a result built on them would report missing entries that are only hidden.
- **Rule:** a short page is not the end. A Freshworks list is read until every wanted id was seen, until a page brings
  nothing new, or to the page limit (20 pages of 100); past the limit the missing ids stay unconfirmed. Create screen
  fields are read up to 5 pages.
- **Rule:** a finding of a catalogue that was not read this time stays, with the time of its last read, and only while the
  basis is the same.
- **Rule:** the basis (`METADATA_BASIS_SQL`) is the version of the check, the rule's revision and both connections as last
  saved. A result with another basis is ignored by health and the Inbox, and the rule is due at once. A change of what
  the check compares raises the leading number of the basis.
- **Rule:** health and the Inbox never call a provider. They read the stored row (`metadataItems`), for enabled rules
  with a current result only.
- **Rule:** the server timer checks at most one rule per minute, the one due the longest among those polling is expected
  for (enabled, both connections, inside the operating schedule), whose sites are not rate limited and which maintenance
  does not hold (§23). A rule is due again 24 hours after a check, or 1 hour after one that a rate limit, outage or missing answer
  left incomplete. **Check now** (`POST`) ignores the schedule, maintenance and the on/off state.
- **Rule:** a check sends at most 60 requests, one after another, and none after 120 seconds. A 429 goes through
  `applyRateLimit` and ends the reads of that site only; so does an outage or a missing answer. Another failure without
  an HTTP status, such as an answer over the 5 MB of `diagnosticRead`, leaves only its own list `NOT_CHECKED` and is not
  temporary (`gotNoAnswer`, shared with the connection diagnostics). A paused site is not asked (§20). Two checks never
  read one connection at the same time (**Check now** answers 409).
- **Rule:** `RuleSettings` collects the settings as the engine uses them, in the directions the rule syncs: the first
  status or priority row of a name or code per direction, the active field rows into a field up to
  the first without a condition (§57), the option row that
  `findValueMappingEntry` picks, the first user row of an agent (Freshworks → Jira) or of a Jira user (Jira →
  Freshworks), and nothing a field mapping replaces (status rows, priority rows, the fallback user). A change of these
  rules in the engine changes this module in the same change.
- **Rule:** a value the engine writes must be usable (`shapeJiraFieldValue` for Jira options, a priority of the
  project's scheme, an active user or agent, a status of the issue type's workflow); a value it only reads must merely
  exist. A disabled option or a user who left is no finding there.
  - **Why:** old records still hold it. The row `Retired → low` maps them, and removing it on the advice of a finding
    would send the raw text to a Freshworks dropdown; removing the row of a person who left would unassign their tickets.
- **Rule:** the priorities of a project come from `allowedValues` of the create screen, not from `priority/search` with a
  `projectId`: that one needs the scope `manage:jira-configuration`, so a scoped API token gets a 401 (seen 2026-12-24).
- **Rule:** the Jira status of a creation-default row is checked only when the row also moves issues, and the advice is then
  to keep the row: without it new tickets get another Freshworks status.
- **Rule:** a new rule option that names provider metadata must be added to `RuleSettings`.
- **Rule:** `getTicket` does not request `conversations` (JFSHD-197), so a hand-typed filter or field row on that key, or
  on a path into it such as `conversations.0.body_text`, reads nothing and is a finding. Other keys with a dot are not checked.
- **Rule:** there is no dismiss, so the operator must be able to end every finding by editing the rule, and `action`
  says how. A finding also ends at the next check after the provider side is fixed. Do not add a finding for a setting
  the editor cannot change or for a state that is not drift (an id field whose option row never held an id).
- **Why:** an operator acts on a finding, for example removes a mapping row. A finding made from a hidden or cut list
  would make them break a working rule. A stored result keeps health and the Inbox free of provider calls (§22). What was
  probed on a sandbox (2026-12-24) or read in the provider's API reference:
  - Jira `/user/bulk` answers `null` in the place of an unknown account.
  - Freshservice ignores `page` on `ticket_form_fields` and returns all fields.
  - Freshservice `GET /agents` lists deactivated agents with `active: false` by default (API reference).
  - On Freshdesk `contact.active` only means that the e-mail address was verified (API reference), so only
    `deactivated: true` counts.
  - A Freshworks agent without the right to view agents gets 403 for agents and groups: `NOT_CHECKED`, not missing.
- **Known remainders:**
  - Whether a transition is reachable from an issue's current status is not checked: it needs an issue.
  - A status row that holds a transition name instead of a status is reported, although the engine accepts it.
  - Default values, `emptyFallback`, the values of filters and field mapping conditions, and JQL are not checked. A JQL that fails shows as a polling error.
  - Of a transition field (`jiraTransitionFields`) and a field on resolve or close (`freshResolveFields`) only the field is
    checked, not the value it writes: an option removed there gives no finding.
  - Priorities are compared with the project only when the create screen has the priority field; otherwise only with the
    site, and the list is `PARTIAL`.
  - A list over 5 MB is never read, so the Jira fields of a very large site stay `NOT_CHECKED`.
  - A newly required Jira field is not reported.
  - Jira field options are checked only for fields on the create screen.
  - Only Jira custom fields are checked as fields.
  - A missing entry can also mean that the account lost access to it.
  - Freshdesk could not be checked live (the sandbox account is suspended).
  - Entries past the page limit of a list (more than 2,000) stay unconfirmed.
  - The request and time limits are shared by both sites, and Jira is read first.
  - A status that only another issue type's workflow has is reported for a row that moves issues, although a linked issue
    whose type was changed could use it.
  - With a mapping into `workspace_id`, group option rows are not checked: only the rule's own workspace is read.
  - `connections.updated_at` holds whole seconds, so a connection saved twice within a second, with a check ending in
    between, keeps that result until the next check.
- **Check:** `src/tests/metadataCheck.test.ts`, `src/tests/apiMetadataCheck.test.ts` and
  `src/tests/dashboardMetadataCheck.test.ts`.

## 54. The diagnostic summary is built from an allowlist

- **Rule:** the summary (`src/web/diagnosticSummary.ts`, JFSHD-181; dialog in `src/web/parts/diagnosticSummary.ts`) is
  built from what is allowed, never by cleaning a stored text. A line holds a fixed word, a whole number, a UTC time, a
  version of a known shape, the error category, the fixed wording of the error hint or a random alias. The branded type
  `Safe` marks these values, so the compiler refuses a stored string as a line.
  - **Why:** an operator hands this text to someone who must not see names, keys, field values or configuration. A regex
    cannot know every secret in free text.
- **Rule:** a new line goes through a helper (`known`, `count`, `utc`, `version`, the alias function; `word` for a
  literal of the module), never through a cast of a stored value. A new enum value is added to its table (the compiler
  asks for it). A value that is missing reads `not recorded`, an unlisted word `not recognized`.
- **Rule:** the hint is safe only because `errorHint` is fixed wording (§29): a hint that quoted the error would leak
  here. It is called without the rule and its connections, because their settings change its wording (a scoped token,
  Bypass mandatory fields), so it can differ from the hint on the page.
- **Rule:** a time is printed only from SQLite or ISO text: `new Date()` also reads `SD-4521`, as the year 4521.
- **Rule:** aliases (`rule-xxxxx`, `run-xxxxx`, `issue-xxxxx`, `ticket-xxxxx`) are random, not hashes: record keys are
  few enough to try them all against a hash. They have letters only, so an alias is not read as a ticket id. A record is
  scoped by the site of the rule's connection, so two connections to one site give one name. Aliases are never stored.
- **Rule:** the text is a snapshot: what is copied is what is shown, also when the page refreshes behind the dialog.
  Building, showing and copying it make no request.
- **Rule:** the category comes from `src/services/queue/errorCategory.ts`, because browser code must not import
  `errorClassifier.ts` (it reaches the database module). The `Dockerfile` web stage copies each shared file (§26).
- **Why:** a debug trace (§48) is the opposite tool. It holds full content (keys, field values, comments) for someone
  trusted; the summary is for someone who must not see it.
- **Known remainders:**
  - A reload starts new aliases, so summaries copied before and after it cannot be matched. A record summarized before
    the rules are loaded, or under a rule that is gone or unreadable, has a name of its own.
  - A failed run of **Reconcile links** reads `UNKNOWN` without a hint: its text starts with the record
    (`linkReconciler.ts`), while `errorCategoryOf` and `errorHint` read the start of the text (§29).
  - An Inbox **By cause** group row has no button; the jobs it lists have one.
- **Check:** `src/tests/dashboardDiagnosticSummary.test.ts` and `src/tests/browser/dashboardSmoke.test.ts`.

## 55. The mapping diagram asks the engine's own decisions

- **Rule:** the Table / Diagram view of the rule editor's status, priority and field mapping stages
  (`src/web/mappingDiagram.ts`, JFSHD-183; part `src/web/parts/wizard/diagram.ts`) computes no mapping of its own. It
  calls the `explain…` functions of `statusPriorityRules.ts` for statuses and priorities and
  `findPreferredFieldMapping` and `possibleWriters` (`fieldMapping.ts`) for field rows. A new reason for which the sync
  does not use a row is added there, or to the diagram, in the same change.
  - **Why:** a picture that disagrees with the engine is worse than the table alone.
- **Rule:** `statusPriorityRules.ts`, `fieldMapping.ts` and `triggerFilterText.ts` import only types and never
  `traceContext.ts` (Node-only): the browser bundle includes them, and the `Dockerfile` web stage copies them (§26).
- **Rule:** row numbers are those of the form, although rows that are not filled in are left out.
- **Rule:** a filled arrowhead means the sync uses the row in that direction for the chosen event (create or update). A
  hollow one means the row allows the direction but is not used (an earlier row comes first, the default for new tickets
  wins, "Sync on create" or "Sync on update" is off, a field mapping owns the value). No arrowhead means the row or the
  rule does not sync that way. A dashed line has no row: a built-in rule or the default for new tickets joins the two.
  Which row with a condition fills a field depends on the record (§57), so every row of `possibleWriters` has a filled one
  and its details name what it depends on.
- **Rule:** several values that become one are allowed and never worded or coloured as an error (§32).
- **Rule:** the view reads the form only: no request, no save and no change of the form, so the editor stays without
  unsaved changes. The `wizardDiagram` getter keeps the last diagram under the JSON of its inputs, because every binding
  reads it; a new input goes into that object, or a change of it draws nothing.
- **Why:** one selection read the getter about 20 times, and a build that looked the owner up per row and pair took
  seconds with a hundred field rows.
- **Rule:** the diagram replaces the whole Table view of its stage. The Status matrix stage holds more than the matrix
  there (`Fields on resolve / close` and the sections after it), so the diagram names those sections; a new section of
  the stage is added to that text (`wizard-diagram-hidden-settings`).
- **Why:** settings that vanish without a word look as if the rule does not have them.
- **Rule:** for statuses and priorities the lines without a row appear only for the selected value, so the diagram stays
  readable; the built-in pairs of the field diagram are always drawn. Selecting never moves a node.
- **Check:** `src/tests/mappingDiagram.test.ts` (parity with `ruleMapping.ts`, the field mappers and `previewRule`),
  `src/tests/dashboardMappingDiagram.test.ts` and `src/tests/browser/dashboardSmoke.test.ts`.
- **Known remainders:** the diagram shows the rows. It does not show the option values inside a field row (only their
  number), a cross-reference field that on create replaces the value of a row into the same field
  (`freshCustomFieldForIssueKey`, `jiraCustomFieldForTicketId`), the platform checks (ticket type on Freshservice, a
  field the product lacks: the warnings and the preview show those), conflict policy, filters, held statuses
  (`unsyncedStatus`, `pendingJiraTransition`) or whether Jira offers the transition (§30).

## 56. A deletion is acted on once, after a second look

`onRemoteDelete` and `onCommentDelete` (JFSHD-114) write to the record or the copy that is left.
`src/services/sync/remoteDeletion.ts` does it for records, `markDeletedComments` in `commentSync.ts` for comments.

- **Rule:** the 404 that marks a pair never triggers a write. It queues one `REMOTE_DELETION` job for 15 minutes later
  (`REMOTE_DELETION_DELAY_MS`), which takes the pair's lock, reads both records from their own endpoints and acts only when
  exactly one is gone (404, or `deleted: true`). Only a 404 is "gone": every other failure is thrown, so the job is retried.
  Never act from an error message, the mark or a sub-resource answer.
  - **Why:** any 404 marks a pair (§14), also one of a file or a comment list, a permission changed for a moment, or a ticket
    trashed by mistake. Closing the other record cannot be taken back by the hub.
- **Rule:** the delay belongs to the mark (`missingRemote.notBefore`), not to the job. A job of the pair can already be queued
  or running when the policy starts (a sweep's, one of an earlier mark, one postponed by a gate), and the enqueue keeps it;
  acting on it would close the other record moments after the first 404.
- **Rule:** before it acts on a missing Jira issue, the job asks `mypermissions` whether the account can still browse the
  project. If not, nothing is written and the policy waits. Jira gives the same 404 for a deleted and a hidden issue, and a
  permission change or a removed project would otherwise close every ticket of the rule in one sweep. The question comes
  before "both records are gone" and before the direction check, or a hidden issue would end the policy for good. A yes is
  followed by one more read of the issue: the delay is long over by then, and with the access just restored the first 404 is
  old.
- **Rule:** the rule is read again after the provider reads and decides then: an operator who switches it off, or changes the
  policy, while the job reads must not see the record closed. The same check follows the note, before the close.
- **Rule:** a `REMOTE_DELETION` job never clears the mark. It completes whatever made the 404, so with a lasting 404 of a file
  every sweep would fail, alert, be cleared and start over. Finding both records, it sets `policy` to `FOUND`. The mark keeps
  the pair out of the sweep, so the sweep queues this job for it instead: with nothing in its place, a real deletion after one
  false 404 would never be noticed. A record missing then gets its own delay (`PENDING`), not an action at once.
- **Rule:** the policy runs once per mark. `missingRemote.policy` is `PENDING` from the 404 and `DONE` after the policy ran
  or decided not to; a cleared mark takes it away. A pair marked without a policy has none, so choosing a policy never acts
  on old deletions by itself; the next job that meets the 404 (a push, for example) starts it. For the same reason a
  save that takes the rule back to `MARK_MISSING` cancels what is still `PENDING` or `FOUND`
  (`dropWaitingDeletionPolicies`): an operator does that to stop the closing, and a policy chosen months later would act on
  those pairs at once. A rule that is only switched off keeps them. The job's own 404 does not
  queue it again (that would repeat every 15 minutes); the linked sweep queues what is still `PENDING`.
- **Rule:** the policy follows the sync direction, like any other change: a deleted record acts only on a side the rule
  writes to from there.
- **Rule:** after `CLOSE_COUNTERPART` the survivor's status goes into its baseline (`recordFreshWrite` / `recordJiraWrite`),
  also when it was already closed, with every field that differs between the reads before and after the close (a resolution,
  an assignee set by the workflow). Those clear the checksum, and the next poll of the survivor would then
  read the deleted record (`LAST_WINS`), fail and alert, so the checksum is set when nothing else differs from the baseline.
  When something does, it is an edit that never reached the deleted record: a baseline that took it in would lose it if that
  record comes back.
- **Rule:** after the note the survivor is read again before its status is judged. A note can reopen a closed ticket through a
  helpdesk automation; judged by the read from before, it would be logged as already closed and stay open.
- **Rule:** the note goes through `deliverSideEffect`, before the status, and its reservation is completed only when the
  policy is `DONE`: a rule without technical signatures has no marker to find it by. A reservation without an answer and
  without a note to find does not hold the policy up: it is logged as maybe missing, never posted again. A cleared mark
  deletes the reservation, because its source names that mark and nothing else would ever complete it.
- **Rule:** a comment counts as deleted only when it is missing from a complete listing and from a second look (Jira: its own
  GET; Freshworks: a second listing). Both listings are paged by offset, so a comment deleted while the pages are read moves
  another one out of the list.
- **Rule:** a Jira 404 alone is no deletion of a comment. An account that lost a role sees every comment restricted to it
  disappear, on every issue. `countDeletedComments` reads the deletions from the issue's history, where a hidden comment
  leaves nothing; minus the ones already settled (`countForgottenComments`) there must be one for each missing comment, or
  none is marked. Only deletions since ten minutes before the first comment of the pair was recorded count
  (`commentLedgerStart`); the ten minutes are for a comment that is deleted while its copy is delivered. The start is one per
  pair, like the settled count: with a start per comment the subtraction would take away deletions that were not counted. The
  history holds the old text as wiki markup, so an entry cannot be tied to one comment.
- **Rule:** only a copy is ever written. The two ids of a row look alike when the *copy* was deleted, and writing the wrong
  side would overwrite a person's comment. `synced_comments.source` names the side the comment was written on; a row from
  before that column needs our comment marker of the deleted original in the copy, read before the write: a copy missing from
  one listing is not known to be gone. The same holds for a copy that answers 404 in Jira: it can be hidden, and a row
  settled then would keep the text of the deleted note for good. Never conclude the side from "neither our author
  nor our marker": a copy written without markers under an earlier sync account looks like that, too. And a missing marker
  proves nothing about the other side: the row becomes `UNKNOWN`, never the opposite source, which would later overwrite the
  original when its copy is deleted.
- **Rule:** settling a deleted comment deletes its reservations (`forgetDeletedComment`): a delivery is completed only while
  its comment is listed, so they would keep the pair in the Inbox for good.
- **Rule:** the placeholder carries an effect marker, not the comment's own marker, and the row forgets the original. So the
  copy is written once, never flows back, and a comment that becomes visible again is copied as a new note.
- **Known remainders:**
  - An issue hidden by issue security, or moved to a project the account cannot browse, counts as deleted while the old
    project can be browsed. The note says "was deleted, or the sync account can no longer see it".
  - On an issue where, after the pair's first recorded comment, another comment was deleted that the ledger does not count (a
    copy of ours, one never copied, one of a visibility the rule no longer syncs, or one whose row is `UNKNOWN`), a hidden
    comment can still be taken for deleted. It is copied again when it becomes visible.
  - On such an issue a hidden copy can likewise be taken for deleted; it then keeps the text of the deleted note. So can one
    when a copied Jira comment was deleted in the same time and the Jira → Freshworks pass has not settled that one yet.
  - A rule with both linked-record checks off has no sweep, so a policy left `PENDING` waits for the next 404 of the pair.
  - A connection pointed at another Freshworks account with the confirmed site change makes its tickets answer 404, and the
    policy believes it. The confirmation warns that the pairs would name unrelated records.
  - Files and images already copied with a comment stay; so does a copy without markers whose row has no source.
  - A restored record neither gets the status of the closed one nor reopens it.
  - An edit of the survivor after the policy ran still tries to reach the deleted record and fails (§14). Unlink the pair (§17).
  - When the close was accepted but its answer (or the read after it) was lost, the retry finds the record closed and cannot
    tell the other fields the close or the note's automations changed from an edit: the next poll of the survivor can fail
    and alert, and they are sent if the record comes back. An edit made between the two reads of a close is taken for a
    change of the close.
  - An automation that reopens the survivor only after it was read again (they run in the background) leaves it open, and the
    next poll tries to send that status to the deleted record. The policy does not run twice.
  - A transition path that fails part way with an error other than "no transition" leaves the reached status outside the
    baseline until the retry, so one poll of the issue in between can fail.
- **Check:** `src/tests/deletionPolicy.test.ts` (each policy both ways and its quiet polls, the second look, wrong 404s, lost
  project, direction, rule off or changed, policy taken back, a note that reopens, schedule, lost answers, undelivered edits,
  new deletion after a restore) and `src/tests/commentDeletion.test.ts` (both directions, deleted copies, hidden comments,
  paging, visibility, rows without a source). Seen on a live Jira Cloud (2026-12-29): 404 for a deleted issue by key and by
  id, for its comments, for a deleted comment and for `mypermissions` of an unknown project; deleting a comment moves the
  issue's `updated` and adds one `comment` entry to its history, also for an internal or a restricted one; creating or
  editing one adds none. The Freshworks side (trash answers `deleted: true`, writes to it 405) is from the official
  documentation only.

## 57. A field mapping condition is a switch of one row for one record

- **Rule (one evaluation, JFSHD-95):** `ruleForRecord` (`src/services/sync/mappingCondition.ts`) is the only place that
  checks `FieldMapping.condition`. It checks `jiraFilters` on the Jira issue in Jira → Freshworks and `freshFilters` on the
  ticket in Freshworks → Jira, always on the record the value comes from, and returns a copy of the rule in which a row that
  does not apply has `conditionUnmet` set to that direction. Both handlers and the rule preview call it once, before the
  baselines; everything after it reads the copy through `isActiveMapping`. The mark names the direction because the same rows
  are also read for the other one in the same run. The mark is never stored.
  - **Why:** a second evaluation later in a run could see another record (a readback) and disagree with the first.
- **Rule:** a row whose condition is not met behaves like a row whose create or update switch is off (§31): it is left out
  whole, default and fallback included, and it still owns its field, so the status rows, priority rows and user mappings stay
  off for it. The first row in list order that is on and whose condition is met fills the field. Code that reads a stored rule
  (settings check, warnings, diagram, visibility report) knows no record and asks `possibleWriters`: every active row up to
  the first without a condition.
- **Rule (what a switch sends):** a condition can change without a change of any mapped field, so the checksum and the value
  comparison do not see it. The mapping signatures do: a field that a conditional row can write has the signature of the one
  row that fills it for the record, and none when no row does. A row that starts to fill its field therefore sends its value
  once, and a condition that ends sends nothing: the target keeps its value. The end is recorded all the same, also by a run
  that finds the checksum unchanged and returns early (`signaturesAfterRun`), but never by a read that is older than the last
  synced one (`staleUpdate`): its condition fields are old too.
  - **Why:** the field a condition reads is often not mapped. While the early return saved nothing, the pair still said that
    the row filled the field: the next row took over from it and cleared an agent's value with its empty one.
- **Rule (in step):** a row that is **in step** sends nothing when it starts: its field has already had the present value of its
  source. The link's `jiraMappingSignatures` / `freshMappingSignatures` record it per row: `<field>: ~<signature>` names the
  row that fills the field, and a key `~<signature>` a row that is in step. The two are separate, because a row can fill its
  field without being in step. A row gets there by filling the field, by a write of the other direction through a row of the
  same two fields (`signaturesAfterWrite`), or by the start of a pair (`startingSignatures`: a creation, for the direction
  that did not create, and a manual link; it also names the rows that fill their fields already, so a row that applied all
  along never counts as one that starts). It leaves when its source changes while it does not fill the field, when a write of
  another row or of the default sync changes its source, when another row writes its field, or when the value could not be
  written (`undelivered`: a Jira user without an agent, a value the Jira field does not accept, a status without a
  transition; also `pendingJiraFields` and a pending initial status). A write that stores the same value changes nothing.
  - **Why:** without it a write that makes the other side's condition true (an issue becomes a bug, its type is copied to the
    ticket, the ticket's condition reads that field) comes straight back. With a value mapping that is not one to one, or a
    rich-text field, that overwrites the user's value with a poorer one. The first version kept one signature per field, which
    cannot say that two rows are in step at a time (two Jira fields filled from one ticket field).
- **Rule (labels and tags):** a write of labels or tags is a merge. It also carries items that only the written side has, so
  it never puts the row of the other direction in step. A start of that row only adds items, so sending it is harmless.
- **Rule:** a condition that starts to hold never clears the target: an empty source sends nothing unless the row has an empty
  fallback. Empty is what the mapper would write as empty: also an empty Jira document, and an empty list, for which it does
  not use the fallback (`hasEmptySource`). A row that takes over from another one does send an empty value, because the old
  value was the other row's; two spellings of a field are one field here (`fieldOfKey`).
- **Rule:** the signature leaves the condition out. An edit of a condition alone sends a value only to pairs it newly applies
  to. A field without conditional rows has the signature it had before conditions existed (all rows of one spelling together),
  so an upgrade sends nothing; `isInStep` reads that form too, so a first condition on a field re-sends nothing either, and
  `comparedSignatures` knows the row that filled a field when its last condition is removed.
- **Rule (creation):** what Jira puts into a field that a creation left out because of a condition (a default) becomes the
  baseline, also when a recovery finishes the creation, or the next run takes it for an edit and overwrites the ticket's
  value.
- **Rule (conflicts):** the `LAST_WINS` comparison leaves out a mapped field whose row does not apply. The run writes nothing
  there, so an edit of that field in the target must not hold back the other fields. The status, priority and assignee /
  responder are always compared, as for a row that is switched off.
- **Rule:** the API refuses a condition for a direction the row does not sync (nothing would check it, and the row would look
  conditional while it always syncs) and one on a row into the title or description (`conditionRefusal`). The condition object
  is strict for the same reason: a misspelt key would drop it. The editor must never drop a condition on its own except for a
  direction the row does not sync. One for a direction that only the rule does not sync is kept, sent and shown as not used.
  - **Why no title or description:** a creation needs a subject and summary, and descriptions have image, file and marker
    paths of their own that would all have to follow the switch.
- **Known remainders:**
  - A condition reads the record as the run read it. A value it needs that only another run writes (the ticket's copy of the
    issue type, for example) counts from the next poll.
  - Under `FRESH_WINS` a poll writes no field Jira → Freshworks on a linked pair, so a condition on that side matters only for
    creations and manual syncs; the same holds for `JIRA_WINS` the other way.
  - A row that reads the Jira status while that status is held (§30, §50) counts as sent when its condition starts to hold.
  - A value that is cleared in the same poll in which the condition starts to hold is sent as empty: the source did change.
  - Without its condition a row reads like a row added to the rule on the pairs it never applied to, so there an empty source
    clears the target, as it does for every added row.
  - A Jira user without an agent is not sent when the user is mapped later, as in a rule without conditions, but it is sent
    when the condition starts to hold again.
  - A field that is not on the Jira edit screen is pending by its name, not by the row whose value was left out. When another
    row fills the field by the time it can be written, that row sends its value, also when it was in step.
  - When the first run after a field gets its first condition, or loses its last one, is a write of the other direction, a
    row that reads the written field keeps the state it had before the edit. A row that was in step then sends the value
    only with the next change of its source; one that never applied sends it back once, as an added row does.
  - When Jira cannot be read right after a creation, a default it gave a field left out by a condition goes to the ticket
    once, as a default priority does (§30).
  - Two rows of one rule whose conditions both read a field that the other direction writes can switch each other. Each
    switch sends at most once per real change, so it settles, but the last writer decides.
- **Check:** `src/tests/conditionalFieldMappings.test.ts` (creation, switches both ways, empty sources, echoes with a lossy
  value mapping, several rows into one field, owned status, priority and assignee, every conflict policy, edits of the
  condition, pending fields and statuses, labels and tags, manual link, preview, trace), `src/tests/integrationTransfer.test.ts` (schema, export,
  import, apply), `src/tests/metadataCheck.test.ts` and `src/tests/bulkPreviewRequests.test.ts`. A change of this logic is
  worth a random test: rows, conditions, edits and polls at random must end quiet, never write a value back to the field it
  came from, and leave each field with the value of the row that applies. That test found the one-signature defect above; the
  same steps against `main` with a rule without conditions must give the same writes and stored signatures, and a rule whose
  conditions always hold the same writes as `main` without them.

## 58. A query over all links blocks everything

- **Rule:** SQLite runs on the event loop of the one server process, so a query stops HTTP, polling and every queue slot until
  it returns. Code that runs on a timer, in the health report or for a dashboard page finds its rows through an index, or
  walks a bounded window (§27). It never searches or parses the `metadata` of all links.
- **Rule:** work that needs every link of a rule reads them with `syncLinkPages` (500 at a time) and gives the event loop a
  turn after each page, if nothing forbids it (§8). A save that changes a mapping does: the signatures of the links have to
  be recorded before the new rule is stored (§49), so there the pages only save memory. `getSyncLinksByIntegration` reads
  all links at once and is for tests.
- **Rule:** a step that writes many links runs the same prepared statements for all of them (`saveSyncLink`). SQLite keeps
  about 30 KB for the two statements of a link, and Node.js frees them only after the step: a rule save that had to complete
  50,000 links took 1.4 GB for statements alone.
- **Rule:** an index and its query take their condition or order from one constant (`FLAGGED_LINK_SQL`, `PENDING_LINK_SQL`,
  `LINK_ORDER_SQL`), because SQLite uses a partial index only for a query that repeats its condition. A stored database
  keeps the index it has: `CREATE INDEX IF NOT EXISTS` looks at the name only. So a changed constant needs a new index name
  and a `DROP` of the old one, and no test notices when that is forgotten, because the tests create their databases anew.
- **Rule:** an index in the order of a list is for one page. A query that reads every row is faster with a table scan and a
  sort (a `+` before the column of the order keeps SQLite from the index): in index order each row comes from another place
  of the file, which took 5.5 s instead of 1.4 s for 100,000 links that were not in the file cache.
- **Rule:** the condition of an index uses only text functions that every SQLite knows. The `sqlite3` program of a host
  reads all index definitions before its first statement. One older than 3.38 does not know `->` and would refuse the whole
  file, in the middle of a [restore](deployment.md#restore-procedure). A JSON function also fails on a row that is not valid
  JSON: the index is then not created, and the server does not start.
- **Rule:** every index is written with each change of its columns, and a queue job changes its status several times. Look
  first for an index that a new one makes redundant (`idx_queue_status_type` took the place of `idx_queue_claim`).
- **Rule:** read the plan of a statement that has both an equality and a range. The server never runs `ANALYZE`, and without
  statistics SQLite prefers an index with a range on its second column to the index of the key. Raising a waiting job by its
  `dedup_key` walked the whole backlog that way: a discovery page of 100 waiting records took 2.6 s with 200,000 waiting jobs.
  A `+` before the column of the range (`+priority > ?`) leaves only the key, and the page takes 0.7 ms. Of two equalities it
  took the wrong one as well: every save of a rule looked for its links without a connection by the rule, and read all of
  them to find none (`backfillLegacyConnectionIds`). An operator can run `ANALYZE` all the same. Its statistics say there that
  every link has the same connection, and SQLite scans the table; `unlikely()` around the comparison keeps the index.
- **Rule:** a number that no index can answer and that every dashboard asks for on a timer is counted once for all of them
  and reused for a multiple of the time its count took, for a minute at most (`src/routes/api/dailyStatsCache.ts`,
  JFSHD-226). A slow count then runs rarely, and a fast one still gives current numbers; a fixed lifetime would make a small
  installation look stale for no gain. An answer that ends with today is not reused on the next UTC day, and no answer while
  the clock shows a time before its count: after the clock was set back it would stay until that time has come again. Two
  views of one number (here the chart periods) use the same count, or they contradict each other on the screen.
- **Rule:** a schema step belongs in `initSchema`, which keeps SQLite's temporary data in memory (`temp_store`). Elsewhere a
  step over a large table needs a temporary file, and the server does not start where it cannot write one
  (`schemaMigration.test.ts`).
- **Why:** measured in JFSHD-162 ([Performance](performance.md)): the health report, which every open dashboard asks for
  every 16 seconds, took 1.4 s with 100,000 links and 13 s with 1,000,000, because it searched the metadata of every link
  for two flags. A partial index on the same condition and one on `queue_jobs(status, type)` brought it to 0.02 s and
  0.08 s (JFSHD-225). The links of a rule take about 10 KB of memory each while they are loaded, so the sweep of a rule with
  500,000 pairs exceeded the default heap limit of Node.js and ended the server process, again after every restart; one of
  50,000 stopped the server for 3 s at a time (JFSHD-227).
- **Known remainders:** the present code breaks the rule in the places listed in
  [Performance §7](performance.md#7-what-limits-a-large-installation). They are fine at 10,000 links. Do not copy
  them, and take a place off that list when it is fixed.
- **Check:** `npm run bench -- --links 100000 --only '<case name or regex>'` before and after the change; a new query that
  can grow with the links, jobs or log entries gets a case in `scripts/bench-cases.mjs`. `scripts/bench.test.mjs` runs
  every case in CI but checks no timing. `src/tests/queryPlans.test.ts` checks the query plans of the health report, the lists
  and the claim; it takes the statements from the calls themselves. `src/tests/dailyStats.test.ts` checks how long a count is
  reused, the periods, midnight UTC, a clock that was set back and the purge. `src/tests/linkPages.test.ts` checks the pages,
  their turns and which links the attention list looks at.

## 59. A request body is checked only when its route is in the schema table

- **Rule:** the `preValidation` hook of `src/routes/api.ts` finds the body schema of a POST or PUT route by the text of its
  path in `bodySchemas` (`src/routes/api/bodySchemas.ts`). A new, renamed or moved route gets its key in the same change.
  A route whose handler checks the body itself, or reads none, goes on the list in `src/tests/apiBodySchemas.test.ts`
  instead. It moves to the table when its handler begins to read a body: no test notices that.
- **Why:** a missing or misspelt key raises no error: the hook finds no schema and lets the body through, neither checked
  nor converted. Without its key, `POST /api/sync/manual` accepts a body that names both records, queues the ticket id
  `"12"` as text and answers 500 instead of 400 to a numeric issue key. Before JFSHD-150 no test noticed a lost key of
  that route, of `POST /api/migration/dry-run` or of `PUT /api/settings/maintenance/windows/:id`.
- **Check:** `src/tests/apiBodySchemas.test.ts` compares the registered routes with the table and sends each route that has
  a schema a body the schema refuses.
