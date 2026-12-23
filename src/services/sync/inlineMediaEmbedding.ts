import crypto from 'node:crypto';
import { DomUtils, parseDocument } from 'htmlparser2';
import type { JiraClient } from '../jira/jiraClient.js';
import { adfToHtml, descriptionToAdf } from '../jira/adfHelper.js';
import type { FreshAttachment, JiraAttachment, JiraIssue } from '../../types/index.js';
import type { InlineImageMedia } from './inlineImageService.js';
import { classifySyncError } from '../queue/errorClassifier.js';
import { SIGNATURE_PARAM } from '../http/signedUrl.js';
import { currentTrace } from '../trace/traceContext.js';

/** Inline-image helpers shared by comments and descriptions: Jira media resolution and ADF media embedding. */

export function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export const unescapeHtml = (value: string) => value.replace(/&quot;/g, '"').replace(/&#0*39;|&apos;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** Freshworks renames uploads (e.g. spaces become underscores), so names are compared in this form. */
export const comparableFilename = (name: string) => name.replace(/[^\w.-]/g, '_').toLowerCase();

/** Whether an error is worth retrying later (rate limit, outage, network) instead of keeping a text placeholder. */
export function isTransientError(err: any): boolean {
  const status = Number(err?.response?.status ?? err?.status);
  const category = classifySyncError(err).category;
  return category === 'RATE_LIMIT' || category === 'UPSTREAM_OUTAGE' || category === 'NETWORK_ERROR' || status === 429 || status >= 500;
}

/** The sanitized message of an error for a trace line, or undefined: trace code never throws. */
export function traceErrorText(err: unknown): string | undefined {
  try { return classifySyncError(err).sanitizedMessage; } catch { return undefined; }
}

/** Maps each transferred image filename to its Jira Media Services UUID; images without one keep the text placeholder. */
export async function resolveInlineMediaIds(
  media: Array<{ filename: string; jiraAttachmentId: string | null }>, jiraClient: Pick<JiraClient, 'getAttachmentMediaId'>
): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  for (const item of media) {
    if (!item.jiraAttachmentId || ids.has(item.filename)) continue;
    try {
      const uuid = await jiraClient.getAttachmentMediaId(item.jiraAttachmentId);
      if (uuid) ids.set(item.filename, uuid);
      else currentTrace()?.debug(`Image ${item.filename}: Jira returned no media id for attachment ${item.jiraAttachmentId}, its [Image: X] placeholder stays text`,
        { filename: item.filename, jiraAttachmentId: item.jiraAttachmentId });
    } catch (err: any) {
      if (isTransientError(err)) throw err;
      console.warn(`[SyncEngine] Could not resolve Jira media id for inline image ${item.filename}:`, classifySyncError(err).sanitizedMessage);
      currentTrace()?.warn(`[SyncEngine] Could not resolve Jira media id for inline image ${item.filename}: ${classifySyncError(err).sanitizedMessage}`);
    }
  }
  return ids;
}

/**
 * The filename of a paragraph that consists only of the `[Image: filename]` placeholder (em marks allowed).
 * Whitespace text and hard breaks around it are ignored: the Freshdesk editor wraps pasted images as
 * `<div><span><img></span><br>\n</div>`.
 */
function placeholderFilename(node: any): string | undefined {
  if (node?.type !== 'paragraph' || !Array.isArray(node.content)) return undefined;
  const filler = (child: any) => child?.type === 'hardBreak' ||
    (child?.type === 'text' && !(child.marks || []).length && typeof child.text === 'string' && !child.text.trim());
  const meaningful = node.content.filter((child: any) => !filler(child));
  const only = meaningful.length === 1 ? meaningful[0] : undefined;
  if (only?.type !== 'text' || typeof only.text !== 'string') return undefined;
  if ((only.marks || []).some((mark: any) => mark.type !== 'em')) return undefined;
  return /^\[Image: (.+)\]$/.exec(only.text)?.[1];
}

/**
 * Replaces paragraphs consisting only of the `[Image: filename]` placeholder with an inline mediaSingle node.
 * Only filenames present in `mediaIds` qualify; ids never come from user HTML.
 */
export function embedInlineMedia(doc: any, mediaIds: Map<string, string>): any {
  if (mediaIds.size === 0 || !Array.isArray(doc?.content)) return doc;
  const produced = new Set<any>();
  const converted = doc.content.map((node: any) => {
    const filename = placeholderFilename(node);
    const id = filename ? mediaIds.get(filename) : undefined;
    if (!filename || !id) return node;
    const media = { type: 'mediaSingle', attrs: { layout: 'center' },
      content: [{ type: 'media', attrs: { type: 'file', id, collection: '', alt: filename } }] };
    produced.add(media);
    return media;
  });
  if (!produced.size) return { ...doc, content: converted };
  // Freshworks wraps images as <p><img></p>, which leaves empty paragraphs around the placeholder paragraph.
  const blank = (node: any) => node?.type === 'paragraph' &&
    (node.content || []).every((child: any) => child?.type === 'text' && !String(child.text ?? '').trim());
  const content = converted.filter((node: any, index: number) =>
    !(blank(node) && (produced.has(converted[index - 1]) || produced.has(converted[index + 1]))));
  return { ...doc, content };
}

/** Whether the document contains at least one mediaSingle node. */
export function hasMediaSingle(doc: any): boolean {
  return Array.isArray(doc?.content) && doc.content.some((node: any) => node?.type === 'mediaSingle');
}

/**
 * The attributes of every media node of an ADF document, in document order. A file placed inside a line of text is a
 * `mediaInline` node: only the `syncOnlyPublicAttachments` check asks for those too (`withInline`), because the comment
 * and description passes transfer every node returned here (Project Pitfalls §4).
 */
export function collectAdfMedia(doc: any, withInline = false): any[] {
  const media: any[] = [];
  const visit = (node: any): void => {
    if (node?.type === 'media' || (withInline && node?.type === 'mediaInline')) media.push(node.attrs || {});
    for (const child of Array.isArray(node?.content) ? node.content : []) visit(child);
  };
  visit(doc);
  return media;
}

/** Thrown when a media node cannot be tied to exactly one attachment of the issue. */
export class AmbiguousMediaError extends Error {
  constructor() { super('Cannot unambiguously resolve Jira comment media to an issue attachment'); }
}

/**
 * Resolves ADF media nodes to attachments of the issue: by attachment id, else by alt filename, else by
 * the Cloud media UUID (looked up through `mediaIdCache`, which callers may share across calls).
 * Returns the attachments (each once) and a map from the label a placeholder shows (alt or id) to the
 * attachment filename. Throws AmbiguousMediaError unless every media node matches exactly one attachment.
 */
export async function resolveJiraMediaAttachments(
  jiraClient: Pick<JiraClient, 'getAttachmentMediaId'>, issue: JiraIssue, media: any[],
  mediaIdCache: Map<string, Promise<string | undefined>> = new Map()
): Promise<{ attachments: JiraAttachment[]; filenames: Map<string, string> }> {
  // Media IDs in Cloud ADF are UUIDs, not REST attachment IDs. Only use
  // unambiguous metadata from this issue, never URLs supplied in comment text.
  const resolved: JiraAttachment[] = [];
  const filenames = new Map<string, string>();
  const conflicting = new Set<string>();
  for (const attrs of media) {
    const attachments = issue.fields?.attachment || [];
    const byId = attachments.filter((att) => attrs.id != null && String(att.id) === String(attrs.id));
    const matches = byId.length ? byId : attachments.filter((att) => attrs.alt && att.filename === attrs.alt);
    if (!matches.length && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(attrs.id || '')) {
      // Native Cloud file comments may have no alt/filename. Join only
      // against provider-issued media IDs for this issue's attachments.
      for (const att of attachments) {
        const id = String(att.id);
        if (!mediaIdCache.has(id)) mediaIdCache.set(id, jiraClient.getAttachmentMediaId(id));
        if (await mediaIdCache.get(id) === attrs.id.toLowerCase()) matches.push(att);
      }
    }
    if (matches.length !== 1) throw new AmbiguousMediaError();
    const label = attrs.alt || attrs.id ? String(attrs.alt || attrs.id) : undefined;
    // A label shared by different files identifies none of them, so it is left unresolved.
    if (label && !conflicting.has(label)) {
      const known = filenames.get(label);
      if (known !== undefined && known !== matches[0].filename) { filenames.delete(label); conflicting.add(label); }
      else filenames.set(label, matches[0].filename);
    }
    if (!resolved.some(att => att.id === matches[0].id)) resolved.push(matches[0]);
  }
  return { attachments: resolved, filenames };
}

/**
 * ADF for a Freshworks description whose images were transferred to Jira. `[Image: name]` paragraphs become
 * media nodes for the freshly uploaded `media` and, for an image that came back from Freshworks as a placeholder,
 * for an attachment the CURRENT Jira description already shows. Placeholder labels are user-controlled text, so
 * only attachments referenced by media nodes of the description as read from Jira before this write are
 * candidates (never other attachments of the issue, which may be private); a label qualifies when it equals the
 * filename or the media label of exactly one of them. Ambiguous media resolution means no candidates.
 * Everything else stays text.
 */
export async function buildJiraDescriptionAdf(
  html: string, media: InlineImageMedia[] | undefined, jiraKey: string, jiraClient: Pick<JiraClient, 'getAttachmentMediaId' | 'getIssue'>
): Promise<any> {
  const doc = descriptionToAdf(html);
  const ids = await resolveInlineMediaIds(media ?? [], jiraClient);
  const pending = [...new Set((doc.content || []).map(placeholderFilename))].filter((label): label is string => Boolean(label) && !ids.has(label as string));
  if (pending.length) {
    const current = await jiraClient.getIssue(jiraKey);
    let candidates: JiraAttachment[] = [];
    let labelFilenames = new Map<string, string>();
    const shown = collectAdfMedia(current.fields?.description);
    if (shown.length) {
      try {
        ({ attachments: candidates, filenames: labelFilenames } = await resolveJiraMediaAttachments(jiraClient, current, shown));
      } catch (err: any) {
        if (isTransientError(err)) throw err;
      }
    }
    const existing: InlineImageMedia[] = [];
    for (const label of pending) {
      const matches = candidates.filter(att => att.filename === label || labelFilenames.get(label) === att.filename);
      if (matches.length === 1) existing.push({ filename: label, jiraAttachmentId: String(matches[0].id) });
    }
    for (const [filename, id] of await resolveInlineMediaIds(existing, jiraClient)) ids.set(filename, id);
    // A label no image of the current Jira description stands behind is user text: it stays a placeholder (§4).
    const trace = currentTrace();
    if (trace) {
      const kept = pending.filter(label => !ids.has(label));
      if (kept.length) trace.debug(`Description placeholders kept as text: ${kept.length}`, { labels: kept, reason: 'no media id: not uploaded by this run, not shown by the current Jira description (Project Pitfalls §4), or Jira returned none' });
    }
  }
  return embedInlineMedia(doc, ids);
}

export function positiveIntId(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  return typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : undefined;
}

export function freshAttachmentUrl(attachment: Pick<FreshAttachment, 'attachment_url' | 'url'> & { content_url?: string | null }): string | undefined {
  for (const candidate of [attachment.attachment_url, attachment.content_url, attachment.url]) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    try {
      const parsed = new URL(candidate);
      if (['https:', 'http:'].includes(parsed.protocol) && !parsed.username && !parsed.password) return candidate;
    } catch { /* Try the next provider URL field. */ }
  }
  return undefined;
}

export function freshUrlAttachmentId(src: string): number | undefined {
  try {
    const parsed = new URL(src, 'https://fresh.invalid');
    if (!['https:', 'http:'].includes(parsed.protocol)) return undefined;
    const match = /(?:^|\/)(?:helpdesk\/attachments|api\/v2\/(?:itil_)?attachments)\/([1-9]\d*)(?:\/|$)/i.exec(parsed.pathname);
    return match ? positiveIntId(match[1]) : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `src` carries a signature parameter: it may be signed for one read and expire. */
export function isSignedUrl(src: string): boolean {
  try { return [...new URL(src).searchParams.keys()].some(key => SIGNATURE_PARAM.test(key)); } catch { return false; }
}

export function stableImageUrl(src: string): string {
  try {
    const url = new URL(src);
    for (const key of [...url.searchParams.keys()]) {
      if (SIGNATURE_PARAM.test(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    return url.toString();
  } catch {
    return src;
  }
}

export type ImageAltLookup =
  | ((attribs: Record<string, string>) => string | undefined)
  | {
      byDataId?: ReadonlyMap<string, string> | Record<string, string>;
      bySrc?: ReadonlyMap<string, string> | Record<string, string>;
      /**
       * Label of an image transferred to Jira (the filename of its Jira copy). It wins over the alt text, because
       * Jira renders the copy's media node with that filename, not with the Freshworks alt (JFSHD-103).
       */
      transferred?: (attribs: Record<string, string>) => string | undefined;
      /** Only `transferred` images become placeholders; alt text and the other lookups are ignored. */
      transferredOnly?: boolean;
    };

function mapLookup(source: ReadonlyMap<string, string> | Record<string, string> | undefined, key: string): string | undefined {
  if (!source || !key) return undefined;
  return typeof (source as ReadonlyMap<string, string>).get === 'function'
    ? (source as ReadonlyMap<string, string>).get(key)
    : (source as Record<string, string>)[key];
}

/**
 * Rewrites `<img alt="name">` tags (or alt-less `<img>` tags resolved via `altLookup`) as `<em>[Image: name]</em>`
 * so descriptions with embedded and with placeholder images compare equal. An image `altLookup.transferred` knows
 * gets that label instead of its alt. Unresolved images stay as they are.
 */
export function imagesAsPlaceholders(html: string, altLookup?: ImageAltLookup): string {
  if (!/<img\b/i.test(html)) return html;
  const document = parseDocument(html, { decodeEntities: true, withStartIndices: true, withEndIndices: true });
  const images = DomUtils.getElementsByTagName('img', document.children, true);
  if (!images.length) return html;

  let result = '';
  let lastEnd = 0;
  for (const image of images) {
    if (image.startIndex == null || image.endIndex == null) continue;
    const lookup = altLookup && typeof altLookup !== 'function' ? altLookup : undefined;
    let label = lookup?.transferred?.(image.attribs) || (lookup?.transferredOnly ? undefined : image.attribs.alt || undefined);
    if (!label && altLookup && !lookup?.transferredOnly) {
      if (typeof altLookup === 'function') {
        label = altLookup(image.attribs);
      } else {
        const dataId = image.attribs['data-id'];
        const src = image.attribs.src || '';
        const urlId = src ? freshUrlAttachmentId(src) : undefined;
        label = (dataId ? mapLookup(altLookup.byDataId, dataId) : undefined)
          ?? (src ? mapLookup(altLookup.bySrc, src) ?? mapLookup(altLookup.bySrc, stableImageUrl(src)) : undefined)
          ?? (urlId ? mapLookup(altLookup.byDataId, String(urlId)) : undefined);
      }
    }
    if (!label) continue;
    result += html.slice(lastEnd, image.startIndex) + `<em>[Image: ${escapeHtml(label)}]</em>`;
    lastEnd = image.endIndex + 1;
  }
  return lastEnd === 0 ? html : result + html.slice(lastEnd);
}

/** The block placeholder processFreshHtmlImagesForJira puts in place of an image transferred to Jira as `filename`. */
export const transferredImagePlaceholder = (filename: string) => `<p><em>[Image: ${escapeHtml(filename)}]</em></p>`;

/**
 * The Freshworks description `html` with each `<img>` that `tied` names a Jira copy for (`registryTiedCopy`) replaced by
 * that copy's block placeholder, as processFreshHtmlImagesForJira writes a tied image; other images stay as they are.
 * Nothing is downloaded. The Freshworks -> Jira update uses it with `syncInlineImages` off (JFSHD-146), so a genuine
 * Freshworks edit keeps a Jira image that Jira already shows (buildJiraDescriptionAdf embeds it only then, §4) instead
 * of writing `[Image: <alt>]` text over it.
 */
export function tiedImagesAsPlaceholders(html: string, tied: (attribs: Record<string, string>) => string | undefined): string {
  if (!/<img\b/i.test(html)) return html;
  const document = parseDocument(html, { decodeEntities: true, withStartIndices: true, withEndIndices: true });
  let result = '';
  let lastEnd = 0;
  for (const image of DomUtils.getElementsByTagName('img', document.children, true)) {
    if (image.startIndex == null || image.endIndex == null) continue;
    const copy = tied(image.attribs);
    if (!copy) continue;
    result += html.slice(lastEnd, image.startIndex) + transferredImagePlaceholder(copy);
    lastEnd = image.endIndex + 1;
  }
  return lastEnd === 0 ? html : result + html.slice(lastEnd);
}

/**
 * The Freshworks description `html` as the Freshworks -> Jira write leaves it in Jira, rendered back by adfToHtml
 * (JFSHD-105). Each image `altLookup.transferred` ties to its Jira copy becomes the block placeholder the write puts in
 * its place (so an image inside a block of text splits that block, as in Jira), the other images become placeholders as
 * in imagesAsPlaceholders, and the result takes the write's HTML -> ADF conversion and media embedding. Undefined when
 * no image is tied, or when an image would keep no label: the round trip would turn it into text and lose its identity.
 */
export function descriptionAsWrittenToJira(html: string, altLookup: ImageAltLookup): string | undefined {
  const transferred = typeof altLookup === 'function' ? undefined : altLookup.transferred;
  if (!transferred || !/<img\b/i.test(html)) return undefined;
  const document = parseDocument(html, { decodeEntities: true, withStartIndices: true, withEndIndices: true });
  const labels = new Set<string>();
  let result = '';
  let lastEnd = 0;
  for (const image of DomUtils.getElementsByTagName('img', document.children, true)) {
    if (image.startIndex == null || image.endIndex == null) continue;
    const label = transferred(image.attribs);
    if (!label) continue;
    labels.add(label);
    result += html.slice(lastEnd, image.startIndex) + transferredImagePlaceholder(label);
    lastEnd = image.endIndex + 1;
  }
  if (!labels.size) return undefined;
  const placeholders = imagesAsPlaceholders(result + html.slice(lastEnd), altLookup);
  if (/<img\b/i.test(placeholders)) return undefined;
  // Media ids do not matter here: adfToHtml labels a media node with its alt, the filename.
  return adfToHtml(embedInlineMedia(descriptionToAdf(placeholders), new Map([...labels].map(label => [label, label]))));
}

/**
 * Key of an `<img>` that survives re-signed URLs: a digest of its `data-id`, else of its URL without signature
 * parameters. A digest, because the URL is requester-supplied and may carry a secret in another parameter.
 */
export const omittedImageKey = (attribs: Record<string, string>) =>
  crypto.createHash('sha256').update(attribs['data-id'] || stableImageUrl(attribs.src || '')).digest('hex');

/** The placeholder inside the mark tags adfToHtml renders around one text node, in any order. */
const OMITTED_IMAGE = /((?:<(?:em|strong|del|u|a href="[^"]*")>)+)\[Image omitted\]((?:<\/(?:em|strong|del|u|a)>)+)/g;
/** The `[Image: label]` placeholder of an image (a media node, or the text of one) inside the same mark tags. */
const LABELLED_IMAGE = /((?:<(?:em|strong|del|u|a href="[^"]*")>)+)\[Image: ([^<\]]*)\]((?:<\/(?:em|strong|del|u|a)>)+)/g;
/** Ours is italic (`<em>`, plus whatever marks the image's position had) and its tags are balanced. */
const isOwnPlaceholder = (open: string, close: string) => open.includes('<em>') && open.split('<').length === close.split('</').length;

/**
 * Puts the Freshworks images that were omitted on the way to Jira (`omitted`, in document order) back in place of
 * their `[Image omitted]` placeholders, as the exact tags of the current Freshworks description `target`, so a Jira
 * description written to Freshworks never replaces them with text. Only when every placeholder is still there and
 * every image is still in `target`; otherwise `html` is returned unchanged, because which image a placeholder
 * stands for is then unknown. The tags come from the field being written, so nothing new becomes visible. A signed `src`
 * `pageUrl` knows (an attachment of the ticket, omitted for its size) becomes that URL, as in restoreTransferredImages.
 */
export function restoreOmittedImages(
  html: string, target: string, omitted: readonly string[] | undefined, pageUrl?: (attribs: Record<string, string>) => string | undefined
): string {
  if (!omitted?.length || [...html.matchAll(OMITTED_IMAGE)].filter(match => isOwnPlaceholder(match[1], match[2])).length !== omitted.length) return html;
  const document = parseDocument(target, { decodeEntities: true, withStartIndices: true, withEndIndices: true });
  const images = DomUtils.getElementsByTagName('img', document.children, true);
  const tags: string[] = [];
  for (const key of omitted) {
    const index = images.findIndex(image => omittedImageKey(image.attribs) === key);
    const image = index < 0 ? undefined : images.splice(index, 1)[0];
    if (image?.startIndex == null || image.endIndex == null) return html;
    const page = image.attribs.src && isSignedUrl(image.attribs.src) ? pageUrl?.(image.attribs) : undefined;
    const tag = target.slice(image.startIndex, image.endIndex + 1);
    tags.push(page ? withSrc(tag, page) : tag);
  }
  let next = 0;
  // The other marks (bold signature block, link around a logo) stay around the restored tag.
  return html.replace(OMITTED_IMAGE, (whole, open: string, close: string) =>
    isOwnPlaceholder(open, close) ? `${open.replace('<em>', '')}${tags[next++]}${close.replace('</em>', '')}` : whole);
}

/**
 * The Freshworks description `html` with the images that were omitted on the way to Jira (`omitted`, in document order)
 * replaced by the `[Image omitted]` placeholder processFreshHtmlImagesForJira writes in their place, the reverse of
 * restoreOmittedImages, so `html` can be compared with a Jira description as that write leaves it. Only when the images
 * of `html` with a recorded key are exactly `omitted`, in that order; otherwise `html` is returned unchanged, so a
 * Freshworks change to those images (one added, removed or moved) still differs.
 */
export function omittedImagesAsPlaceholders(html: string, omitted: readonly string[] | undefined): string {
  if (!omitted?.length) return html;
  const keys = new Set(omitted);
  const document = parseDocument(html, { decodeEntities: true, withStartIndices: true, withEndIndices: true });
  const images = DomUtils.getElementsByTagName('img', document.children, true).filter(image => keys.has(omittedImageKey(image.attribs)));
  if (images.length !== omitted.length || images.some((image, index) => omittedImageKey(image.attribs) !== omitted[index])) return html;
  let result = '';
  let lastEnd = 0;
  for (const image of images) {
    if (image.startIndex == null || image.endIndex == null) return html;
    result += `${html.slice(lastEnd, image.startIndex)}<em>[Image omitted]</em>`;
    lastEnd = image.endIndex + 1;
  }
  return result + html.slice(lastEnd);
}

/**
 * The start tag `tag` with the value of its `src` attribute replaced by `src`, quoted. The attributes are read in order
 * as the HTML tokenizer (and htmlparser2) reads them, skipping quoted values, so ` src=` inside an earlier value (an alt
 * text, a title) is never taken for the attribute; the first `src` counts, as in htmlparser2. Every other byte of the
 * tag stays as it was read; a tag whose first `src` has no value, or that the reading does not get through, is returned
 * unchanged.
 */
function withSrc(tag: string, src: string): string {
  // Separators, the attribute name, then optionally `=` and a double-quoted, single-quoted or unquoted value.
  const attribute = /[\t\n\f\r /]*([^\t\n\f\r />=]+)(?:[\t\n\f\r ]*=[\t\n\f\r ]*("[^"]*"|'[^']*'|[^\t\n\f\r >]*))?/y;
  attribute.lastIndex = /^<[^\t\n\f\r />]+/.exec(tag)?.[0].length ?? 0;
  for (let match = attribute.exec(tag); match; match = attribute.exec(tag)) {
    if (match[1].toLowerCase() !== 'src') continue;
    if (match[2] === undefined) return tag;
    const end = attribute.lastIndex;
    return `${tag.slice(0, end - match[2].length)}"${escapeHtml(src)}"${tag.slice(end)}`;
  }
  return tag;
}

/**
 * Puts Freshworks images that were transferred to Jira back in place of the `[Image: <filename>]` placeholders of
 * their Jira copies, as the tags of the current Freshworks description `target` (JFSHD-105), so a Jira description
 * written to Freshworks neither replaces them with text nor embeds them again as another tag. Jira holds a copy as a
 * media node or, where the Freshworks -> Jira write leaves no media node (a list item, a table cell, a blockquote, a
 * link or other marks around the image), as italic placeholder text; both render as the same placeholder. `labels`
 * gives a tag the filename of its Jira copy (transferredImageLabels). A `src` with signature parameters may be signed
 * for one read only, so a tag `pageUrl` knows (its verified Freshworks attachment) gets that URL instead, as generated
 * HTML does (§3); every other tag is put back exactly as it was read. A label is restored only when every tag of
 * `target` it names is the same tag; with two different tags which one a placeholder stands for is unknown, so it is
 * left as it is. A copy removed or replaced in Jira has no placeholder of its own, so that change is still written.
 * The tags come from the field being written, so nothing new becomes visible.
 */
export function restoreTransferredImages(
  html: string, target: string, labels: (attribs: Record<string, string>) => string | undefined,
  pageUrl?: (attribs: Record<string, string>) => string | undefined
): string {
  if (!html.includes('[Image: ') || !/<img\b/i.test(target)) return html;
  const document = parseDocument(target, { decodeEntities: true, withStartIndices: true, withEndIndices: true });
  const tags = new Map<string, string | null>();
  for (const image of DomUtils.getElementsByTagName('img', document.children, true)) {
    const label = image.startIndex == null || image.endIndex == null ? undefined : labels(image.attribs);
    if (!label) continue;
    const src = image.attribs.src;
    const page = src && isSignedUrl(src) ? pageUrl?.(image.attribs) : undefined;
    const read = target.slice(image.startIndex!, image.endIndex! + 1);
    const tag = page ? withSrc(read, page) : read;
    tags.set(label, tags.has(label) && tags.get(label) !== tag ? null : tag);
  }
  return html.replace(LABELLED_IMAGE, (whole, open: string, label: string, close: string) => {
    const tag = isOwnPlaceholder(open, close) ? tags.get(unescapeHtml(label)) : undefined;
    return tag ? `${open.replace('<em>', '')}${tag}${close.replace('</em>', '')}` : whole;
  });
}
