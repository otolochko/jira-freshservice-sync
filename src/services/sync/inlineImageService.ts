import crypto from 'node:crypto';
import { JiraClient } from '../jira/jiraClient.js';
import { FreshClient } from '../freshservice/freshClient.js';
import { adfToText, htmlToAdf } from '../jira/adfHelper.js';
import { DomUtils, parseDocument } from 'htmlparser2';
import { assertAttachmentSize, isAttachmentPolicyRejection, isAttachmentTooLarge } from '../http/attachmentDownloader.js';
import { isSignedUrl, omittedImageKey, traceErrorText, transferredImagePlaceholder } from './inlineMediaEmbedding.js';
import { tracePass } from '../trace/tracePass.js';
import type { TransferredDescriptionImage } from '../../types/index.js';

/** Remembers which inline images already exist as Jira attachments for one linked pair. */
export interface InlineImageRegistry {
  find(key: string, freshId?: number): string | undefined;
  /** Jira attachment id recorded for a key, when one is known. */
  attachmentId?(key: string, freshId?: number): string | undefined;
  record(key: string, filename: string, jiraAttachmentId: string | null, size: number, freshId?: number): void;
  upload?(key: string, filename: string, buffer: Buffer, jiraKey: string, jira: JiraClient, freshId?: number): Promise<{ filename: string; id: string }>;
  /** Reports an image left out because it is over a size limit, once per image (`imageKey`: its `omittedImageKey`). */
  oversized?(imageKey: string, jiraKey: string, error: unknown, freshId?: number): void;
  /** Whether `oversized` (or the attachment pass) already recorded this image: it is left out without another transfer. */
  isOversized?(imageKey: string, freshId?: number): boolean;
}

/** One transferred inline image: its Jira attachment filename and REST attachment id (null when unknown). */
export interface InlineImageMedia {
  filename: string;
  jiraAttachmentId: string | null;
  /** `omittedImageKey` of the source `<img>`, so the Freshworks tag can be tied to its Jira copy later. */
  key?: string;
}

/**
 * `[omittedImageKey, Jira filename, Jira attachment id]` of each transferred description image (the id left out when
 * unknown), stored on the link as `transferredDescriptionImages`, or undefined when none was transferred.
 */
export function transferredDescriptionImages(media: readonly InlineImageMedia[] | undefined): TransferredDescriptionImage[] | undefined {
  const entries = (media ?? []).flatMap((item): TransferredDescriptionImage[] =>
    !item.key ? [] : item.jiraAttachmentId ? [[item.key, item.filename, item.jiraAttachmentId]] : [[item.key, item.filename]]);
  return entries.length ? entries : undefined;
}

/** Attachment metadata returned by the current Freshworks ticket or conversation API. */
export interface FreshInlineAttachmentMetadata {
  id?: string | number;
  attachment_url?: string | null;
  content_url?: string | null;
  url?: string | null;
  size?: number;
}

function attachmentId(value: unknown): string | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : undefined;
  return typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? value : undefined;
}

function attachmentUrl(attachment: FreshInlineAttachmentMetadata): string | undefined {
  for (const candidate of [attachment.attachment_url, attachment.content_url, attachment.url]) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    try {
      const parsed = new URL(candidate);
      if (['https:', 'http:'].includes(parsed.protocol) && !parsed.username && !parsed.password) return candidate;
    } catch { /* Try the next provider URL field. */ }
  }
  return undefined;
}

function decodePathSafely(value: string): string {
  let current = value;
  for (let i = 0; i < 3; i++) {
    try {
      const decoded = decodeURIComponent(current);
      if (decoded === current) break;
      current = decoded;
    } catch { break; }
  }
  return current;
}

function isFreshApiAttachmentUrl(src: string): boolean {
  try {
    const parsed = new URL(src, 'https://fresh.invalid');
    if (!['https:', 'http:'].includes(parsed.protocol)) return false;
    const normalized = decodePathSafely(parsed.pathname).replace(/\\/g, '/').replace(/\/+/g, '/').toLowerCase();
    return /(?:^|\/)api\/v2\/(?:itil_)?attachments(?:\/|$)/.test(normalized);
  } catch {
    return false;
  }
}

function imageExtension(buffer: Buffer): string {
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'jpg';
  if (buffer.subarray(0, 4).toString('latin1') === 'GIF8') return 'gif';
  if (buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return 'png';
}

export class InlineImageService {
  /**
   * Checks if comment text contains a pairing/anti-loop signature token.
   */
  static isPairingComment(text: string): boolean {
    if (!text || typeof text !== 'string') return false;
    return text.includes('[###jira-sync-hub:') || text.includes('[###external-sync:') || /\[###[a-z0-9_.-]+:/.test(text);
  }

  isPairingComment(text: string): boolean {
    return InlineImageService.isPairingComment(text);
  }

  /** Marker for task descriptions and attachment notes, scoped to the linked pair. */
  static createSideEffectMarker(kind: string, integrationId: string, linkId: string, sourceId: string | number): string {
    const identity = [kind, integrationId, linkId, String(sourceId)].map(part => encodeURIComponent(part));
    return `[###jira-sync-hub:effect|${identity.join('|')}]`;
  }

  /** Stable identity for a bridged item; usable for echo detection and retry recovery. */
  static createCommentMarker(
    sourceApp: 'JIRA' | 'FRESH',
    integrationId: string,
    linkId: string,
    sourceId: string | number
  ): string {
    if (sourceId === undefined || sourceId === null || String(sourceId).trim() === '') {
      throw new Error('A source comment or conversation ID is required for comment synchronization');
    }
    const identity = [integrationId, linkId, sourceApp, String(sourceId)].map(part => encodeURIComponent(part));
    return `[###jira-sync-hub:comment|${identity.join('|')}]`;
  }

  /**
   * Generates a standardized pairing comment with an anti-loop signature token.
   */
  static createPairingComment(
    targetApp: 'JIRA' | 'FRESH',
    targetId: string | number,
    targetUrl: string,
    integrationId: string,
    linkId: string
  ): string {
    return `Paired with ${targetId} - ${targetUrl}\n\n[###jira-sync-hub:${integrationId}|${linkId}]`;
  }

  createPairingComment(
    targetApp: 'JIRA' | 'FRESH',
    targetId: string | number,
    targetUrl: string,
    integrationId: string,
    linkId: string
  ): string {
    return InlineImageService.createPairingComment(targetApp, targetId, targetUrl, integrationId, linkId);
  }

  /**
   * Extracts inline <img> tags from Freshworks HTML (with JWT attachment URLs and optional data-id),
   * downloads the image buffers, uploads them as permanent attachments to the Jira issue,
   * replaces the <img> tags in HTML with `[Image: filename]` placeholders, and derives
   * plain text (for Jira ADF comments) from the transformed HTML.
   * With `omitRejected`, an image without verified provider metadata whose URL the download policy rejects
   * (never fetched) becomes `[Image omitted]` instead of failing, and so does any image over a size limit (reported
   * through `registry.oversized`); other errors of verified images and transient errors still throw.
   * `omitted` lists those images in document order by `omittedImageKey`, so `restoreOmittedImages` can find them again.
   * `tied` names the Jira copy the registry ties such an image to (`registryTiedCopy`); it then becomes that copy's
   * placeholder instead (counted in `tiedCount`, never downloaded and not listed in `media`), so a Jira image the
   * Jira -> Freshworks transfer embedded in Freshworks is not written back as `[Image omitted]`.
   */
  async processFreshHtmlImagesForJira(
    html: string,
    jiraKey: string,
    jiraClient: JiraClient,
    freshClient: FreshClient,
    registry?: InlineImageRegistry,
    attachments?: readonly FreshInlineAttachmentMetadata[],
    options?: { omitRejected?: boolean; tied?: (attribs: Record<string, string>) => string | undefined }
  ): Promise<{ transformedHtml: string; transformedText: string; downloadedCount: number; media: InlineImageMedia[]; omitted: string[]; tiedCount: number }> {
    if (!html || typeof html !== 'string') {
      return { transformedHtml: '', transformedText: '', downloadedCount: 0, media: [], omitted: [], tiedCount: 0 };
    }

    const document = parseDocument(html, { decodeEntities: true, withStartIndices: true, withEndIndices: true });
    const images = DomUtils.getElementsByTagName('img', document.children, true);
    if (images.length === 0) {
      return { transformedHtml: html, transformedText: adfToText(htmlToAdf(html)).trim(), downloadedCount: 0, media: [], omitted: [], tiedCount: 0 };
    }

    const pass = tracePass('Images (Freshworks → Jira)');
    let transformedHtml = '';
    let lastEnd = 0;
    let downloadedCount = 0;
    const media: InlineImageMedia[] = [];
    const omitted: string[] = [];
    let tiedCount = 0;
    let index = 0;

    for (const image of images) {
      index++;
      // htmlparser2 decodes attribute entities without altering URL percent escapes.
      const dataId = attachmentId(image.attribs['data-id']);
      const urlMatch = !image.attribs['data-id'] && image.attribs.src
        ? attachments?.filter(attachment => attachment && attachmentId(attachment.id) && attachmentUrl(attachment) === image.attribs.src)
        : undefined;
      const metadata = dataId
        ? attachments?.find(attachment => attachment && attachmentId(attachment.id) === dataId)
        : urlMatch?.length === 1 ? urlMatch[0] : undefined;
      const freshId = metadata ? Number(metadata.id) : undefined;
      // Only provider metadata from this ticket/conversation can authorize data-id reuse.
      // Never trust a user-controlled src when a matching attachment has no usable URL.
      const src = metadata ? attachmentUrl(metadata) : image.attribs.src;
      if (metadata && !src) throw new Error('Freshworks inline attachment metadata has no usable URL');
      if (!src) { pass?.item('skipped (no src)', { msg: `Image ${index} of ${images.length}: no src, left as it is` }); continue; }
      if (image.startIndex == null || image.endIndex == null) throw new Error('Inline image location unavailable');
      // Never the URL: the image is named by its position, its provider attachment id and its size.
      const imageData = () => ({ index, of: images.length, freshId, dataId, providerMetadata: Boolean(metadata), size: metadata?.size });
      // `kind` is the short reason counted on the pass, `why` the decision that keeps the placeholder (never a URL).
      const omitImage = (kind: 'unverified URL' | 'size limit' | 'policy rejection', why: string, error?: unknown) => {
        const copy = options?.tied?.(image.attribs);
        if (copy) tiedCount++;
        else omitted.push(omittedImageKey(image.attribs));
        transformedHtml += `${html.slice(lastEnd, image.startIndex!)}${copy ? transferredImagePlaceholder(copy) : '<em>[Image omitted]</em>'}`;
        lastEnd = image.endIndex! + 1;
        pass?.item(copy ? 'shown as its Jira copy' : `placeholder kept (${kind})`, { msg: copy
          ? `Image ${index} of ${images.length} not downloaded (${why}): the registry ties it to the Jira copy "${copy}"`
          : `Image ${index} of ${images.length} not transferred, "[Image omitted]" kept: ${why}`,
        data: { ...imageData(), ...(error ? { error: traceErrorText(error) } : {}) } });
      };
      if (!metadata && isFreshApiAttachmentUrl(src)) {
        if (options?.omitRejected) { omitImage('unverified URL', 'an unverified Freshworks attachment URL without provider metadata (Project Pitfalls §6)'); continue; }
        throw new Error('Unverified Freshworks attachment URL rejected');
      }
      const idKey = freshId ? `inline:id:${freshId}` : undefined;
      // A verified data-id tolerates expiring provider URLs; other images require a content hash.
      let filename = idKey ? registry?.find(idKey, freshId) : undefined;
      let mediaAttachmentId: string | null = filename && idKey ? registry?.attachmentId?.(idKey, freshId) ?? null : null;
      if (filename) pass?.item('already in Jira (Freshworks attachment id)');
      if (!filename) {
        // Images without an id whose URLs differ only in the signature share one key, so such a key proves nothing here.
        const identified = Boolean(freshId || image.attribs['data-id'] || !isSignedUrl(src));
        if (options?.omitRejected && identified && registry?.isOversized?.(omittedImageKey(image.attribs), freshId)) { omitImage('size limit', 'over a size limit, recorded by an earlier run (oversize ledger row)'); continue; }
        const omitOversized = (err: unknown): boolean => {
          if (!options?.omitRejected || !isAttachmentTooLarge(err)) return false;
          registry?.oversized?.(omittedImageKey(image.attribs), jiraKey, err, freshId);
          omitImage('size limit', 'over a size limit (Sync Hub download cap or a provider refusal, Project Pitfalls §44)', err);
          return true;
        };
        let buffer: Buffer;
        try {
          assertAttachmentSize(metadata?.size);
          buffer = metadata
            ? await freshClient.downloadAttachment(src)
            : await freshClient.downloadAttachment(src, { allowCredentialed: false });
        } catch (err) {
          if (options?.omitRejected && !metadata && isAttachmentPolicyRejection(err)) { omitImage('policy rejection', 'the download policy rejected the URL, nothing was fetched (Project Pitfalls §6)', err); continue; }
          if (omitOversized(err)) continue;
          pass?.item('failed (download)', { level: 'WARN', msg: `Image ${index} of ${images.length} could not be downloaded: ${traceErrorText(err)}`, data: imageData() });
          pass?.end();
          throw err;
        }
        const hashKey = `inline:sha:${crypto.createHash('sha256').update(buffer).digest('hex')}`;
        filename = registry?.find(hashKey, freshId);
        if (filename) mediaAttachmentId = registry?.attachmentId?.(hashKey, freshId) ?? null;
        if (filename) pass?.item('already in Jira (same content)', { msg: `Image ${index} of ${images.length} already in Jira ${jiraKey} as ${filename} (same content)`,
          data: { ...imageData(), filename, jiraAttachmentId: mediaAttachmentId } });
        if (!filename) {
          const filenameId = image.attribs['data-id']?.replace(/[^a-zA-Z0-9_-]/g, '_');
          filename = `inline_${filenameId || Date.now()}_${index}.${imageExtension(buffer)}`;
          let jiraAttachmentId: string | null;
          if (registry?.upload) {
            let uploaded: { filename: string; id: string };
            try { uploaded = await registry.upload(hashKey, filename, buffer, jiraKey, jiraClient, freshId); }
            catch (err) {
              if (omitOversized(err)) continue;
              pass?.item('failed (upload to Jira)', { level: 'WARN', msg: `Image ${index} of ${images.length} could not be uploaded to Jira ${jiraKey}: ${traceErrorText(err)}`, data: imageData() });
              pass?.end();
              throw err;
            }
            filename = uploaded.filename;
            jiraAttachmentId = uploaded.id;
          } else {
            const uploaded = await jiraClient.addAttachment(jiraKey, filename, buffer);
            jiraAttachmentId = Array.isArray(uploaded) && uploaded[0]?.id ? String(uploaded[0].id) : null;
          }
          mediaAttachmentId = jiraAttachmentId;
          registry?.record(hashKey, filename, jiraAttachmentId, buffer.length, freshId);
          pass?.item('transferred', { msg: `Image ${index} of ${images.length} transferred to Jira ${jiraKey} as ${filename}`,
            data: { ...imageData(), filename, jiraAttachmentId: mediaAttachmentId, bytes: buffer.length } });
        }
        if (idKey) registry?.record(idKey, filename, mediaAttachmentId, buffer.length, freshId);
      }
      downloadedCount++;
      media.push({ filename, jiraAttachmentId: mediaAttachmentId, key: omittedImageKey(image.attribs) });

      const prefix = html.slice(lastEnd, image.startIndex);
      transformedHtml += `${prefix}${transferredImagePlaceholder(filename)}`;
      lastEnd = image.endIndex + 1;
    }

    transformedHtml += html.slice(lastEnd);
    pass?.end({ images: images.length, omitRejected: Boolean(options?.omitRejected) });

    return {
      transformedHtml,
      transformedText: adfToText(htmlToAdf(transformedHtml)).trim(),
      downloadedCount,
      media,
      omitted,
      tiedCount
    };
  }
}
