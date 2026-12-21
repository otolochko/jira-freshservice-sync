import crypto from 'node:crypto';
import type { AppDatabase } from '../../db/database.js';
import type { JiraClient } from '../jira/jiraClient.js';
import type { FreshClient } from '../freshservice/freshClient.js';
import type { FreshTicket, IntegrationRule, JiraIssue, SyncLink, SyncLog } from '../../types/index.js';
import { adfToHtml, isLossyImageRendering, normalizeDescription } from '../jira/adfHelper.js';
import { classifySyncError } from '../queue/errorClassifier.js';
import { embedFreshInlineImages } from './commentSync.js';
import { traceJiraAttachmentTransfer, transferJiraAttachmentWithOutcome } from './attachmentSync.js';
import { recordFreshWrite } from './linkSnapshots.js';
import { effectIdentity, itemFailure } from './sideEffectHelpers.js';
import { sideEffectKey, throwSideEffectFailures } from './sideEffectRecovery.js';
import { warnSwallowed } from './handlerContext.js';
import { currentTrace } from '../trace/traceContext.js';
import { tracePass } from '../trace/tracePass.js';
import {
  collectAdfMedia, comparableFilename, descriptionAsWrittenToJira, freshAttachmentUrl, freshUrlAttachmentId, imagesAsPlaceholders, isTransientError, omittedImageKey,
  omittedImagesAsPlaceholders, positiveIntId, resolveJiraMediaAttachments, restoreOmittedImages, restoreTransferredImages, stableImageUrl, traceErrorText, unescapeHtml,
  type ImageAltLookup
} from './inlineMediaEmbedding.js';
import { findPreferredFieldMapping } from './fieldMappers.js';

/** Jira description images in the Freshworks description: the placeholders adfToHtml renders become embedded images. */

const PLACEHOLDER = /<em>\[Image: ([^<\]]*)\]<\/em>/g;

/**
 * The ADF document that feeds the Freshworks description, or undefined when the description does not sync
 * from Jira. Without a description mapping it is the Jira description; a mapping uses its own Jira field.
 */
export function jiraDescriptionDoc(issue: JiraIssue, integration: IntegrationRule, isCreate = false): any {
  const mapping = findPreferredFieldMapping(integration.fieldMappings, 'JIRA_TO_FRESH', isCreate, m => m.freshField === 'description');
  if (mapping) {
    if (mapping.direction === 'FRESH_TO_JIRA') return undefined;
    if (isCreate && mapping.syncOnCreate === false) return undefined;
    if (!isCreate && mapping.syncOnUpdate === false) return undefined;
  }
  const value: any = issue.fields?.[mapping ? mapping.jiraField.replace(/^fields\./, '') : 'description'];
  return value && typeof value === 'object' && value.type === 'doc' ? value : undefined;
}

/**
 * Embeds into `html` the placeholders whose Freshworks attachment id is already recorded, so an update of the
 * Jira description does not strip images that are already embedded. Never transfers anything; unknown images
 * keep their placeholder and are handled by syncJiraDescriptionImagesToFresh afterwards.
 */
export async function embedKnownFreshImages(
  db: AppDatabase, issue: JiraIssue, jiraKey: string, syncLinkId: string,
  jiraClient: JiraClient, freshClient: FreshClient, integration: IntegrationRule, html: string
): Promise<string> {
  if (integration.syncInlineImages === false || !html.includes('[Image: ')) return html;
  const media = collectAdfMedia(jiraDescriptionDoc(issue, integration));
  const known = db.getSyncedFreshAttachmentIds(syncLinkId);
  if (!media.length || !known.size) return html;
  if (!freshClient.getAttachmentPageUrl?.(1) || ![...known.values()].some(id => id != null)) return html;
  try {
    const current = issue.fields?.attachment ? issue : await jiraClient.getIssue(jiraKey);
    const { attachments, filenames } = await resolveJiraMediaAttachments(jiraClient, current, media);
    const freshAttachments = attachments.flatMap(att => {
      const id = known.get(String(att.id));
      return id ? [{ id, name: att.filename }] : [];
    });
    return embedFreshInlineImages(html, freshAttachments, filenames, freshClient) ?? html;
  } catch (err: any) {
    if (isTransientError(err)) throw err;
    console.warn(`[SyncEngine] Could not embed known images for Jira ${jiraKey}: ${classifySyncError(err).sanitizedMessage}`);
    currentTrace()?.warn(`[SyncEngine] Could not embed known images for Jira ${jiraKey}: ${classifySyncError(err).sanitizedMessage}`);
    return html;
  }
}

/** Labels for Freshworks images without alt text: the synced or Freshworks filename by `data-id` and by URL. */
function buildFreshAltLookup(
  db: AppDatabase,
  linkId: string,
  issue: JiraIssue,
  target: Pick<FreshTicket, 'attachments'>
): ImageAltLookup | undefined {
  const byDataId = new Map<string, string>();
  const bySrc = new Map<string, string>();
  const known = db.getSyncedFreshAttachmentIds?.(linkId);
  const jiraNames = new Map((issue.fields?.attachment || []).map(att => [String(att.id), att.filename]));
  if (known) {
    for (const [jiraAttId, freshAttId] of known) {
      if (freshAttId == null) continue;
      const name = jiraNames.get(jiraAttId) ?? db.getSyncedAttachmentName?.(linkId, '', freshAttId);
      if (name && !byDataId.has(String(freshAttId))) byDataId.set(String(freshAttId), name);
    }
  }
  for (const att of target.attachments || []) {
    const id = att?.id != null ? Number(att.id) : NaN;
    if (!Number.isSafeInteger(id) || id <= 0) continue;
    const syncedName = byDataId.get(String(id)) ?? db.getSyncedAttachmentName?.(linkId, '', id);
    const name = syncedName ?? (att.name || att.file_name);
    if (!name) continue;
    if (!byDataId.has(String(id))) byDataId.set(String(id), name);
    const url = freshAttachmentUrl(att);
    if (url) {
      bySrc.set(url, name);
      bySrc.set(stableImageUrl(url), name);
    }
  }
  return byDataId.size || bySrc.size ? { byDataId, bySrc } : undefined;
}

/**
 * Labels Freshworks description `<img>` tags that were transferred to Jira with the filename of their Jira copy,
 * which is what the copy's media node renders as (`[Image: <filename>]`), so the image and its copy compare equal
 * (JFSHD-103). A tag is tied to its copy through the registry (the verified Freshworks id recorded for a Jira
 * attachment is its `data-id`, the attachment of `target` whose provider URL it carries, as
 * processFreshHtmlImagesForJira matched it, or the id in its attachment URL) or, for an image without provider
 * metadata, through the
 * `omittedImageKey` recorded at the transfer (`link.metadata.transferredDescriptionImages`). Only copies the Jira
 * issue still holds count, and a key recorded for two different files identifies neither. `freshId` is the verified
 * Freshworks id through which the registry tied a tag, if it did; `attachmentId` the id of the attachment of `target` it
 * shows, transferred or not. `copy` is the Jira attachment id of the copy
 * transferred for the tag, where it is known: the attachment of that registry row, or the one recorded with the key.
 * An entry recorded without that id (before JFSHD-105 stored it) names the one attachment with its filename only when
 * the registry holds that attachment without a Freshworks id, as the transfer of an image without provider metadata
 * records it; a file uploaded later under the copy's name and sent to Freshworks carries the id of its note attachment.
 */
function transferredImageLabels(
  db: AppDatabase, link: SyncLink, issue: JiraIssue, target: Pick<FreshTicket, 'attachments'>
): {
  label: (attribs: Record<string, string>) => string | undefined;
  freshId: (attribs: Record<string, string>) => number | undefined;
  attachmentId: (attribs: Record<string, string>) => number | undefined;
  copy: (attribs: Record<string, string>) => string | undefined;
} {
  const jiraNames = new Map((issue.fields?.attachment || []).map(att => [String(att.id), att.filename]));
  const jiraFilenames = new Set(jiraNames.values());
  const registry = db.getSyncedFreshAttachmentIds?.(link.id) ?? new Map<string, number | null>();
  const byFreshId = new Map<number, { id: string; name: string }>();
  for (const [jiraAttId, freshAttId] of registry) {
    const name = freshAttId == null ? undefined : jiraNames.get(jiraAttId);
    if (name && !byFreshId.has(freshAttId!)) byFreshId.set(freshAttId!, { id: jiraAttId, name });
  }
  const byKey = new Map<string, string | null>();
  const copyByKey = new Map<string, string | null>();
  for (const [key, name, jiraAttId] of link.metadata?.transferredDescriptionImages ?? []) {
    if (!jiraFilenames.has(name)) continue;
    byKey.set(key, byKey.has(key) && byKey.get(key) !== name ? null : name);
    if (jiraAttId) copyByKey.set(key, copyByKey.has(key) && copyByKey.get(key) !== jiraAttId ? null : jiraAttId);
  }
  // Provider URL -> attachment id; a URL two attachments share (a Freshdesk ?token= URL without its token) is null.
  const byUrl = new Map<string, number | null>();
  const held = new Set<number>();
  const addUrl = (url: string, id: number) => byUrl.set(url, byUrl.has(url) && byUrl.get(url) !== id ? null : id);
  for (const att of target.attachments || []) {
    const id = positiveIntId(att?.id);
    if (id) held.add(id);
    const url = id ? freshAttachmentUrl(att) : undefined;
    if (!id || !url) continue;
    addUrl(url, id);
    if (stableImageUrl(url) !== url) addUrl(stableImageUrl(url), id);
  }
  const urlId = (src: string) => byUrl.get(src) ?? byUrl.get(stableImageUrl(src)) ?? freshUrlAttachmentId(src);
  const tagId = (attribs: Record<string, string>) => positiveIntId(attribs['data-id']) ?? (attribs.src ? urlId(attribs.src) : undefined);
  const freshId = (attribs: Record<string, string>) => {
    const id = tagId(attribs);
    return id && byFreshId.has(id) ? id : undefined;
  };
  return {
    label: attribs => {
      const id = freshId(attribs);
      return (id ? byFreshId.get(id)?.name : undefined) ?? byKey.get(omittedImageKey(attribs)) ?? undefined;
    },
    freshId,
    attachmentId: attribs => {
      const id = tagId(attribs);
      return id && held.has(id) ? id : undefined;
    },
    copy: attribs => {
      const id = freshId(attribs);
      if (id) return byFreshId.get(id)?.id;
      const key = omittedImageKey(attribs);
      const name = byKey.get(key);
      if (!name) return undefined;
      if (copyByKey.has(key)) return copyByKey.get(key) ?? undefined;
      const files = [...jiraNames].filter(([, filename]) => filename === name);
      return files.length === 1 && registry.get(files[0][0]) === null ? files[0][0] : undefined;
    }
  };
}

/**
 * The Jira copy a Freshworks description `<img>` stands for, tied through the registry only: the tag's verified
 * Freshworks id (`data-id`, the attachment of `ticket` whose provider URL it carries, or the id in its attachment URL)
 * is recorded for a Jira attachment, that attachment is the one attachment of the issue with its filename, and it is
 * the copy of that registry row. A key recorded at a transfer never ties here. Used where the Freshworks -> Jira update
 * would otherwise write such an image as `[Image omitted]` over a Jira image (the copy the Jira -> Freshworks transfer
 * embedded in Freshworks, as `<img src=".../helpdesk/attachments/<id>">` without `data-id`); undefined when untied.
 */
export function registryTiedCopy(
  db: AppDatabase, link: SyncLink, issue: JiraIssue, ticket: Pick<FreshTicket, 'attachments'>
): (attribs: Record<string, string>) => string | undefined {
  const { label, freshId, copy } = transferredImageLabels(db, link, issue, ticket);
  return attribs => {
    if (!freshId(attribs)) return undefined;
    const filename = label(attribs);
    const files = (issue.fields?.attachment || []).filter(att => att.filename === filename);
    return filename && files.length === 1 && String(files[0].id) === copy(attribs) ? filename : undefined;
  };
}

/**
 * Compares a Jira description, rendered as HTML, with the Freshworks description `fresh`: equal when it matches `fresh`
 * in place, or as the Freshworks -> Jira write leaves `fresh` in Jira, which gives a transferred image a block of its
 * own, so an image next to text in one block is split there (JFSHD-105). Images become placeholders through
 * `altLookup` on both sides; only the Freshworks side is converted through the write, so every Jira edit still counts.
 */
function sameAsFreshworks(fresh: string, altLookup: ImageAltLookup): (jira: string) => boolean {
  const placeholders = (html: string) => normalizeDescription(imagesAsPlaceholders(html, altLookup));
  const inPlace = placeholders(fresh);
  return jira => {
    const rendered = placeholders(jira);
    if (rendered === inPlace) return true;
    const written = descriptionAsWrittenToJira(fresh, altLookup);
    return written !== undefined && normalizeDescription(written) === rendered;
  };
}

/**
 * Whether Jira already holds the Freshworks description `html` with each image as what the Freshworks -> Jira write
 * left of it: its Jira copy (transferredImageLabels, compared as in sameAsFreshworks) or, for an image the download
 * policy rejected, the `[Image omitted]` placeholder (§6). The Freshworks -> Jira update calls it with
 * `syncInlineImages` off, where it would write each `<img>` as `[Image: <alt>]` text: a forced sync with no Freshworks
 * change then replaced the copy's media node and the placeholder, and the next Jira edit wrote that text over the
 * Freshworks images for good (JFSHD-105). False without an `<img>`, or when an image is neither tied to a copy nor
 * recorded as omitted.
 */
export function jiraHoldsTransferredImages(
  db: AppDatabase, link: SyncLink, issue: JiraIssue, ticket: Pick<FreshTicket, 'attachments'>, html: string
): boolean {
  return jiraImagesHeldBy(db, link, issue, ticket, html) !== null;
}

/**
 * The decision of {@link jiraHoldsTransferredImages} with its reason: which comparison found Jira holding the
 * description, or null when it does not (and for `html` without an `<img>`). `jiraHoldsTransferredImages` delegates to it.
 */
export function jiraImagesHeldBy(
  db: AppDatabase, link: SyncLink, issue: JiraIssue, ticket: Pick<FreshTicket, 'attachments'>, html: string
): string | null {
  if (!/<img\b/i.test(html)) return null;
  const altLookup: ImageAltLookup = { transferred: transferredImageLabels(db, link, issue, ticket).label, transferredOnly: true };
  const omitted = link.metadata?.omittedDescriptionImages;
  const jira = adfToHtml(issue.fields?.description);
  // Jira's `[Image omitted]` placeholders become the Freshworks tags again, as in freshDescriptionToWrite (whatever marks
  // are around them). That leaves an image the comparison as written cannot carry, so for a block the transfer split
  // around a tied image the omitted Freshworks images become the placeholders instead.
  if (sameAsFreshworks(html, altLookup)(restoreOmittedImages(jira, html, omitted))) return 'Jira holds each image as its copy or as "[Image omitted]"';
  if (Boolean(omitted?.length) && sameAsFreshworks(omittedImagesAsPlaceholders(html, omitted), altLookup)(jira)) {
    return 'Jira holds the description once the omitted Freshworks images are "[Image omitted]" placeholders (a block split around a tied image)';
  }
  return null;
}

/**
 * The description a Jira-side update writes to the Freshworks ticket `target`, or undefined when Freshworks already
 * holds the same description. Shared by jiraToFresh.ts and the rule preview (docs/project-pitfalls.md §3, §10):
 * `[Image omitted]` and the placeholder of an image transferred to Jira become the Freshworks tags again (with
 * `syncInlineImages` off too, JFSHD-105), an embedded image equals its `[Image: X]` placeholder, an image
 * transferred to Jira equals its Jira copy (with `syncInlineImages` off too, and also when the transfer split the block
 * of text the image sat in, next to an `[Image omitted]` image too), our own unmarked `[Image: X]` text for a
 * Freshworks image is no change (JFSHD-100), and images whose Freshworks attachment is known are embedded before a
 * second comparison. Reads only; anything still unembedded follows with syncJiraDescriptionImagesToFresh. A description
 * it holds back is explained in the trace (which predicate fired); it delegates to {@link explainFreshDescriptionToWrite}.
 */
export async function freshDescriptionToWrite(
  db: AppDatabase, issue: JiraIssue, jiraKey: string, link: SyncLink, jiraClient: JiraClient, freshClient: FreshClient,
  integration: IntegrationRule, proposed: any, target: FreshTicket
): Promise<any> {
  const { html, reason } = await explainFreshDescriptionToWrite(db, issue, jiraKey, link, jiraClient, freshClient, integration, proposed, target);
  if (html === undefined && reason) currentTrace()?.debug(`Description not written to Freshworks: ${reason}`);
  return html;
}

/**
 * The decision of {@link freshDescriptionToWrite} with its reason: `html` is the description to write, or undefined when
 * Freshworks already holds it, and then `reason` names the predicate that fired (`sameAsFresh`, `sameWithOmitted`,
 * `isLossyImageRendering`, or `sameAsFresh` again after the known images were embedded); null when it is written.
 */
export async function explainFreshDescriptionToWrite(
  db: AppDatabase, issue: JiraIssue, jiraKey: string, link: SyncLink, jiraClient: JiraClient, freshClient: FreshClient,
  integration: IntegrationRule, proposed: any, target: FreshTicket
): Promise<{ html: any; reason: string | null }> {
  const targetDescription = target.description ?? target.description_text ?? '';
  const imagesSync = integration.syncInlineImages !== false && typeof proposed === 'string';
  const { label: transferred, freshId, attachmentId, copy } = transferredImageLabels(db, link, issue, target);
  // Images the Freshworks -> Jira write left out as "[Image omitted]" or transferred to Jira go back as the tags
  // Freshworks holds, with images on and off (JFSHD-105). A filename names a copy only when one Jira attachment has it,
  // it is the copy transferred for that tag and the registry recorded it (not a new one uploaded under the copy's name,
  // even once it was sent to Freshworks); a tag tied through its verified Freshworks id gets that attachment's page URL
  // in place of a signed one.
  const registered = new Set(db.getSyncedFreshAttachmentIds?.(link.id)?.keys() ?? []);
  const restorable = (attribs: Record<string, string>) => {
    const label = transferred(attribs);
    const copies = (issue.fields?.attachment || []).filter(att => att.filename === label);
    const id = copies.length === 1 ? String(copies[0].id) : undefined;
    return label && id && id === copy(attribs) && registered.has(id) ? label : undefined;
  };
  const pageUrl = (attribs: Record<string, string>) => {
    const id = freshId(attribs);
    return (id && freshClient.getAttachmentPageUrl?.(id)) || undefined;
  };
  const omitted = link.metadata?.omittedDescriptionImages;
  const omittedRestored = typeof proposed === 'string' ? restoreOmittedImages(proposed, targetDescription, omitted, attribs => {
    const id = attachmentId(attribs);
    return (id && freshClient.getAttachmentPageUrl?.(id)) || undefined;
  }) : proposed;
  let description = typeof proposed === 'string'
    ? restoreTransferredImages(omittedRestored, targetDescription, restorable, pageUrl) : proposed;
  const altLookup: ImageAltLookup = imagesSync
    ? { ...buildFreshAltLookup(db, link.id, issue, target), transferred }
    : { transferred, transferredOnly: true };
  // An embedded image and its placeholder are the same description, so an unrelated edit never strips images.
  const sameAsFresh = sameAsFreshworks(targetDescription, altLookup);
  // Our own "[Image: ...]" text for images Freshworks still holds is no Jira change (JFSHD-100), in both modes. That
  // check sees the description before restoreTransferredImages: it renders a restored tag as `[Image: <alt>]`, so
  // images without alt, or with the same alt, would look alike and a reorder or replacement in Jira would not count.
  // A custom mapping may yield a non-string; it is compared as text and written as it is.
  const text = String(description ?? '');
  // A restored `[Image omitted]` image keeps no label (with images off, or without alt), so the comparison as written
  // to Jira cannot carry it; for a block the transfer split around a tied image, Jira as it holds the placeholders is
  // also compared with the omitted Freshworks images as those placeholders (as in jiraHoldsTransferredImages).
  const sameWithOmitted = () => Boolean(omitted?.length) && typeof proposed === 'string' &&
    sameAsFreshworks(omittedImagesAsPlaceholders(targetDescription, omitted), altLookup)(proposed);
  if (sameAsFresh(text)) return { html: undefined, reason: 'sameAsFresh: equal to the Freshworks description, images compared as [Image: X] placeholders (a Jira image is its Freshworks copy)' };
  if (sameWithOmitted()) return { html: undefined, reason: 'sameWithOmitted: equal once the images omitted on the way to Jira are "[Image omitted]" placeholders' };
  if (isLossyImageRendering(String(omittedRestored ?? ''), targetDescription)) {
    return { html: undefined, reason: 'isLossyImageRendering: our own "[Image: X]" text for an image Freshworks still holds is no Jira change (Project Pitfalls §3)' };
  }
  if (!imagesSync) return { html: description, reason: null };
  // Images whose Freshworks attachment is already known are embedded now; the rest follow with the attachment transfer.
  description = await embedKnownFreshImages(db, issue, jiraKey, link.id, jiraClient, freshClient, integration, description);
  return sameAsFresh(description)
    ? { html: undefined, reason: 'sameAsFresh: equal to the Freshworks description once the images with a known Freshworks attachment are embedded' }
    : { html: description, reason: null };
}

/**
 * Replaces the `[Image: ...]` placeholders of the Freshworks description with the Jira images they stand for.
 * Runs after the attachment transfer: an image that has no Freshworks attachment yet is transferred here
 * (deduplicated by Jira attachment id), one transferred without a recorded id is found by filename among the
 * ticket's conversation attachments, and anything else keeps its placeholder. The ticket is written only when
 * something was embedded, and the link baseline is then what Freshworks stored, so the next poll sees no change.
 */
export async function syncJiraDescriptionImagesToFresh(
  db: AppDatabase,
  issue: JiraIssue,
  jiraKey: string,
  freshTicketId: number,
  syncLinkId: string,
  jiraClient: JiraClient,
  freshClient: FreshClient,
  integration: IntegrationRule,
  triggerSource: SyncLog['triggerSource'] = 'POLLING',
  isCreate = false
): Promise<void> {
  if (integration.syncInlineImages === false) return;
  const media = collectAdfMedia(jiraDescriptionDoc(issue, integration, isCreate));
  // Without an attachment page URL (e.g. a test double) nothing can be embedded, so nothing needs reading.
  if (!media.length || !freshClient.getAttachmentPageUrl?.(1)) return;

  const ticket = await freshClient.getTicket(freshTicketId);
  const html = typeof ticket.description === 'string' ? ticket.description : '';
  const labels = new Set([...html.matchAll(PLACEHOLDER)].map(match => unescapeHtml(match[1])));
  if (!labels.size) return;

  let resolved;
  try {
    resolved = await resolveJiraMediaAttachments(jiraClient, await jiraClient.getIssue(jiraKey), media);
  } catch (err: any) {
    if (isTransientError(err)) throw err;
    console.warn(`[SyncEngine] Could not resolve description images of Jira ${jiraKey}: ${classifySyncError(err).sanitizedMessage}`);
    currentTrace()?.warn(`[SyncEngine] Could not resolve description images of Jira ${jiraKey}: ${classifySyncError(err).sanitizedMessage}`);
    return;
  }

  const known = db.getSyncedFreshAttachmentIds(syncLinkId);
  const pass = tracePass('Images (Jira description → Freshworks)');
  const failures: unknown[] = [];
  const freshAttachments: Array<{ id: number; name: string }> = [];
  let conversations: any[] | undefined;
  for (const att of resolved.attachments) {
    if (![...resolved.filenames].some(([label, filename]) => filename === att.filename && labels.has(label))) {
      pass?.item('no placeholder in the Freshworks description', { msg: `Image "${att.filename}" (Jira attachment ${att.id}) left alone: the Freshworks description has no [Image: X] placeholder for it` });
      continue;
    }
    try {
      let freshId = known.get(String(att.id)) ?? null;
      if (freshId != null) pass?.item('already copied', { msg: `Image "${att.filename}" (Jira attachment ${att.id}): registry has Freshworks attachment ${freshId}, no transfer`, data: { jiraAttachmentId: att.id, freshId } });
      if (freshId == null) {
        const identity = effectIdentity('ATTACHMENT_JIRA_TO_FRESH', integration.id, syncLinkId, att.id);
        const pendingIntent = db.getSideEffectIntent?.(sideEffectKey(identity));
        if (!pendingIntent) {
          // Only the note that carries this exact transfer's marker qualifies; a same-named file in a requester
          // reply or another note must never be substituted. Freshworks renames uploads, hence the comparable name.
          conversations ??= await freshClient.getConversations(freshTicketId);
          const own = conversations.filter(item => String(item.body || '').includes(identity.marker) || String(item.body_text || '').includes(identity.marker))
            .flatMap(item => Array.isArray(item.attachments) ? item.attachments : []);
          const named = own.filter(item => comparableFilename(String(item?.name ?? item?.file_name ?? '')) === comparableFilename(att.filename));
          const match = named.length === 1 ? named[0] : own.length === 1 ? own[0] : undefined;
          if (match) {
            const matchedId = Number(match.id);
            if (Number.isSafeInteger(matchedId) && matchedId > 0) {
              freshId = matchedId;
              pass?.item('found by marker', { msg: `Image "${att.filename}" (Jira attachment ${att.id}): found as Freshworks attachment ${matchedId} in the note carrying its marker, no transfer`, data: { jiraAttachmentId: att.id, freshId: matchedId } });
            }
          }
        }
        if (freshId == null) {
          const transfer = await transferJiraAttachmentWithOutcome(db, jiraClient, freshClient, integration, jiraKey, freshTicketId, syncLinkId, att, triggerSource);
          traceJiraAttachmentTransfer(pass, att, freshTicketId, transfer);
          freshId = transfer.freshId;
        }
      }
      if (freshId != null && Number.isSafeInteger(freshId) && freshId > 0) freshAttachments.push({ id: freshId, name: att.filename });
      else currentTrace()?.debug(`Image "${att.filename}" (Jira attachment ${att.id}): placeholder kept, no Freshworks attachment id (over a size limit, or the note listing carried no attachment)`, { jiraAttachmentId: att.id });
    } catch (error) {
      itemFailure(db, failures, error, 'SYNC_ATTACHMENTS', syncLinkId, att.id);
      pass?.item('failed', { level: 'WARN', msg: `Image "${att.filename}" (Jira attachment ${att.id}) not transferred: ${traceErrorText(error)}`, data: { jiraAttachmentId: att.id } });
    }
  }

  const embedded = embedFreshInlineImages(html, freshAttachments, resolved.filenames, freshClient);
  pass?.end({ placeholders: labels.size, embedded: embedded ? [...html.matchAll(PLACEHOLDER)].length - [...embedded.matchAll(PLACEHOLDER)].length : 0 });
  if (embedded) {
    const count = [...html.matchAll(PLACEHOLDER)].length - [...embedded.matchAll(PLACEHOLDER)].length;
    let stored;
    try {
      stored = await freshClient.updateTicket(freshTicketId, { description: embedded });
    } catch (err: any) {
      if (isTransientError(err)) throw err;
      warnSwallowed('Embedding Jira images in the Freshworks description', `#${freshTicketId}`, err);
    }
    if (stored) {
      // Freshworks may rewrite the markup it stores; the baseline must be what it holds, not what was sent.
      if (typeof stored.description !== 'string') {
        try { stored = await freshClient.getTicket(freshTicketId); } catch (error) { warnSwallowed('Reading back Freshworks ticket after update', `#${freshTicketId}`, error); }
      }
      const link = db.getSyncLinkById(integration.id, syncLinkId);
      if (link) {
        recordFreshWrite(link, integration, { description: embedded }, stored);
        db.saveSyncLink(link);
      }
      db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey, freshId: freshTicketId,
        action: 'UPDATE_TICKET', status: 'SUCCESS', triggerSource,
        message: `Embedded ${count} inline image(s) in Freshworks #${freshTicketId} description from Jira ${jiraKey}` });
    }
  }
  throwSideEffectFailures(failures);
}
