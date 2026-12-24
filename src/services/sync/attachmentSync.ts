import crypto from 'node:crypto';
import type { AppDatabase } from '../../db/database.js';
import type { JiraClient } from '../jira/jiraClient.js';
import type { FreshClient } from '../freshservice/freshClient.js';
import type { FreshAttachment, FreshTicket, IntegrationRule, JiraAttachment, SyncLog } from '../../types/index.js';
import { InlineImageService, type InlineImageRegistry } from './inlineImageService.js';
import { deliverSideEffect, recoveryAttachmentFilename, sideEffectKey, throwSideEffectFailures } from './sideEffectRecovery.js';
import { AmbiguousMediaError, collectAdfMedia, comparableFilename, resolveJiraMediaAttachments, traceErrorText } from './inlineMediaEmbedding.js';
import { isJiraCommentInternal } from './commentSync.js';
import { freshConversationFilesBlocked } from './contentVisibility.js';
import { jiraDescriptionDoc } from './descriptionImageSync.js';
import { classifySyncError } from '../queue/errorClassifier.js';
import { currentTrace } from '../trace/traceContext.js';
import { tracePass, type TracePass } from '../trace/tracePass.js';
import { assertAttachmentSize, isAttachmentPolicyRejection, isAttachmentTooLarge } from '../http/attachmentDownloader.js';
import { completeEffect, effectIdentity, escapeHtml, itemFailure, requireMarkerlessTargetBot } from './sideEffectHelpers.js';
import { traceDetail } from './handlerSteps.js';

/** Attachment transfer in both directions and the inline-image registry. */

const FRESH_ATTACHMENT_EFFECT = 'ATTACHMENT_FRESH_TO_JIRA';
const FRESH_INLINE_EFFECT = 'INLINE_FRESH_TO_JIRA';
const inlineIdKey = (id: number) => `inline:id:${id}`;
const INLINE_HASH_PREFIX = 'inline:sha:';
const REGULAR_HASH_PREFIX = 'regular:sha:';

/** `file_hash` of the ledger row of a file over a size limit: seen, never transferred. */
const oversizeKey = (source: 'jira' | 'fresh' | 'image', id: string | number) => `oversize:${source}:${id}`;

/**
 * A file over a size limit can never be delivered, so it is recorded as seen (a one-sided ledger row, which no later
 * pass tries again) with one SKIPPED entry instead of a failure on every pass (Project Pitfalls §44).
 */
function skipOversized(
  db: AppDatabase, syncLinkId: string, row: { key: string; jiraId?: string; freshId?: number; filename: string; size: number },
  log: Pick<SyncLog, 'integrationId' | 'jiraKey' | 'freshId' | 'triggerSource'>, outcome: string, error: unknown
): void {
  if (db.isAttachmentSynced(syncLinkId, row.filename, row.size, row.key)) return;
  db.recordSyncedAttachment(syncLinkId, row.jiraId ?? null, row.freshId ?? null, row.filename, row.size, row.key);
  db.addLog({ id: crypto.randomUUID(), ...log, action: 'SYNC_ATTACHMENTS', status: 'SKIPPED',
    message: `${outcome}: ${classifySyncError(error).sanitizedMessage}` });
}

/**
 * Trace only: what the ledger row a pass skipped a file for is. The `oversize:` row of a file skipped for its size on an
 * earlier run (Project Pitfalls §44) is told apart from a file already copied (counted only), from the row the decision
 * matched (`findSyncedAttachmentRow`), so a trace says why a file is not delivered on this pass. The `oversize:` keys
 * are collected for the pass line (INFO, which a no-op sweep keeps, while the per-file DEBUG line is dropped there).
 */
function traceLedgerHit(
  pass: TracePass, row: { fileHash: string | null }, file: { id: string | number; name: string; size: number }, oversizeRows: string[]
): void {
  if (row.fileHash?.startsWith('oversize:')) {
    oversizeRows.push(row.fileHash);
    pass.item('skipped (over size limit, in ledger)', { msg: `Attachment ${file.id} "${file.name}" not copied: in ledger as ${row.fileHash}`,
      data: { id: file.id, filename: file.name, size: file.size, ledger: row.fileHash } });
    return;
  }
  // A file already copied is the common case of every sweep: counted, without a line of its own.
  pass.item('already copied');
}

/** The pass reason of an item whose delivery failed: a URL the download policy rejected is told apart. */
const failedReason = (error: unknown) => isAttachmentPolicyRejection(error) ? 'failed (download policy rejected the URL)' : 'failed';

/**
 * Why a Freshworks conversation's attachments are not copied to Jira, or null when they are: a private or
 * unknown-visibility note travels only with `syncInternalNotes` (as in comment sync), and a note of the bot account or a
 * pairing note is never copied. The first reason that applies, in that order.
 */
function conversationExclusion(
  conversation: { private?: boolean; user_id?: number | string | null; body?: string | null; body_text?: string | null },
  botId: number | string | undefined, integration: IntegrationRule
): 'private note' | 'bot-authored note' | 'pairing note' | null {
  if (freshConversationFilesBlocked(conversation, integration)) return 'private note';
  if (botId && Number(conversation.user_id) === Number(botId)) return 'bot-authored note';
  if (InlineImageService.isPairingComment(conversation.body || '') || InlineImageService.isPairingComment(conversation.body_text || '')) return 'pairing note';
  return null;
}

async function deliverFreshAttachment(
  db: AppDatabase, jira: JiraClient, jiraKey: string, identity: ReturnType<typeof effectIdentity>,
  filename: string, download: () => Promise<Buffer>
) {
  // Inline and regular delivery can reach the same reservation with different display names.
  identity.marker = db.getSideEffectIntent(sideEffectKey(identity))?.marker ?? recoveryAttachmentFilename(filename, identity);
  let buffer: Buffer;
  const attachment = await deliverSideEffect({ db, identity,
    find: async () => {
      const issue = await jira.getIssue(jiraKey);
      if (!Array.isArray(issue.fields?.attachment)) throw new Error('Invalid Jira attachment recovery listing');
      return issue.fields.attachment.filter(candidate => candidate.filename === identity.marker);
    },
    prepare: async () => { buffer = await download(); },
    create: async () => {
      const result = await jira.addAttachment(jiraKey, identity.marker, buffer);
      return Array.isArray(result) ? result[0] : result;
    }, valid: uploaded => Boolean(uploaded?.id)
  });
  return { id: String(attachment.id), filename: identity.marker };
}

/**
 * Inline images share the Freshworks attachment identity whenever provider metadata confirms it. `source` is the ticket
 * and the trigger of the run, for its log entries.
 */
export function inlineImageRegistry(
  db: AppDatabase, syncLinkId: string, integrationId: string, source: Required<Pick<SyncLog, 'freshId' | 'triggerSource'>>
): InlineImageRegistry {
  const imageOversizeKey = (imageKey: string, freshId?: number) => freshId ? oversizeKey('fresh', freshId) : oversizeKey('image', imageKey);
  const effect = (key: string, freshId?: number) => {
    const legacy = effectIdentity(FRESH_INLINE_EFFECT, integrationId, syncLinkId, key);
    return freshId && !db.getSideEffectIntent(sideEffectKey(legacy))
      ? effectIdentity(FRESH_ATTACHMENT_EFFECT, integrationId, syncLinkId, freshId)
      : legacy;
  };
  const regularKey = (key: string) => REGULAR_HASH_PREFIX + key.slice(INLINE_HASH_PREFIX.length);
  const canReuseRegular = (key: string, freshId?: number) =>
    !freshId && key.startsWith(INLINE_HASH_PREFIX) && !db.getSideEffectIntent(sideEffectKey(effect(key)));
  const pendingRegularId = (key: string, freshId?: number) => canReuseRegular(key, freshId)
    ? db.findPendingFreshAttachmentId(integrationId, syncLinkId, regularKey(key))
    : undefined;
  const findRegular = (key: string, freshId?: number) => {
    if (canReuseRegular(key, freshId) && !pendingRegularId(key, freshId)) {
      return db.findSyncedRegularAttachment(syncLinkId, regularKey(key));
    }
  };
  // Trace only: which key of the registry an image was found by (never the key's hash value beyond its kind).
  const traceRegistryHit = (key: string, freshId: number | undefined, filename: string, regularUpload: boolean) => {
    currentTrace()?.debug(`Inline image registry hit: ${filename}`, {
      by: regularUpload ? 'the content hash of a regular attachment upload' : key.startsWith('inline:id:') ? 'the Freshworks attachment id' : 'the content hash',
      freshId, filename
    });
  };
  return {
    find: (key, freshId) => {
      const filename = db.getSyncedAttachmentName(syncLinkId, key, freshId);
      if (filename) {
        db.completeSideEffectIntent(sideEffectKey(effect(key, freshId)));
        traceRegistryHit(key, freshId, filename, false);
        return filename;
      }
      const regular = findRegular(key, freshId);
      if (regular) traceRegistryHit(key, freshId, regular.file_name, true);
      return regular?.file_name;
    },
    attachmentId: (key, freshId) =>
      db.getSyncedAttachmentJiraId(syncLinkId, key, freshId) ?? findRegular(key, freshId)?.jira_attachment_id,
    upload: async (key, filename, buffer, jiraKey, jira, freshId) => {
      const extension = filename.split('.').pop() || 'png';
      const identity = effect(key, freshId ?? pendingRegularId(key, freshId));
      if (identity.kind === FRESH_ATTACHMENT_EFFECT) identity.sourceSnapshot = { fileHash: regularKey(key) };
      return deliverFreshAttachment(db, jira, jiraKey, identity, `inline_image.${extension}`, async () => buffer);
    },
    record: (key, filename, jiraAttachmentId, size, freshId) => {
      // New uploads already record the verified ID on the hash row. A hash hit on a legacy
      // or previously unidentified image still needs its provider ID linked.
      if (key.startsWith('inline:id:') && db.isAttachmentSynced(syncLinkId, filename, size, undefined, undefined, freshId)) return;
      const sourceId = freshId ?? pendingRegularId(key, freshId);
      db.recordSyncedAttachment(syncLinkId, jiraAttachmentId, sourceId ?? null, filename, size, key);
      const identity = effect(key, sourceId);
      db.completeSideEffectIntent(sideEffectKey(identity));
    },
    oversized: (imageKey, jiraKey, error, freshId) => skipOversized(db, syncLinkId,
      { key: imageOversizeKey(imageKey, freshId), freshId, filename: 'inline image', size: 0 },
      { integrationId, jiraKey, ...source },
      `Freshworks inline image${freshId ? ` ${freshId}` : ''} not copied to Jira ${jiraKey}, "[Image omitted]" written instead`, error),
    isOversized: (imageKey, freshId) => db.isAttachmentSynced(syncLinkId, '', 0, imageOversizeKey(imageKey, freshId))
  };
}

export async function syncFreshAttachmentsToJira(
  db: AppDatabase,
  freshTicket: FreshTicket,
  jiraKey: string,
  syncLinkId: string,
  jiraClient: JiraClient,
  freshClient: FreshClient,
  integration: IntegrationRule,
  triggerSource: SyncLog['triggerSource'] = 'POLLING',
  listConversations = () => freshClient.getConversations(freshTicket.id)
): Promise<void> {
  const conversations = await listConversations();
  const botId = integration.freshConnectionId ? db.getFreshConnectionConfig(integration.freshConnectionId)?.serviceAgentId : undefined;
  const pass = tracePass('Attachments (Freshworks → Jira)');
  const oversizeRows: string[] = [];
  const excludedIds = new Set<string>();
  const attachments = new Map((freshTicket.attachments ?? []).map(att => [String(att.id), att]));
  for (const conversation of conversations) {
    // Private or unknown-visibility notes travel only with syncInternalNotes, mirroring comment sync.
    const excludedBy = conversationExclusion(conversation, botId, integration);
    for (const att of (conversation.attachments ?? []) as FreshAttachment[]) {
      if (excludedBy) {
        if (!excludedIds.has(String(att.id))) {
          pass?.item(`skipped (${excludedBy}${excludedBy === 'private note' ? ', syncInternalNotes off' : ''})`, { msg: `Attachment ${att.id} "${att.name || att.file_name || 'attachment'}" not copied: it belongs to a ${excludedBy}`,
            data: { id: att.id, filename: att.name || att.file_name, size: att.size, conversationId: conversation.id, reason: excludedBy } });
        }
        excludedIds.add(String(att.id));
      } else attachments.set(String(att.id), att);
    }
  }
  const failures: unknown[] = [];
  for (const [id, att] of attachments) {
    if (excludedIds.has(id)) continue;
    try {
      const fileName = att.name || att.file_name || 'attachment';
      const fileSize = Number(att.size) || 0;
      const downloadUrl = att.attachment_url || att.content_url || att.url;

      const ledgerRow = db.findSyncedAttachmentRow(syncLinkId, fileName, fileSize, inlineIdKey(att.id), undefined, att.id);
      if (ledgerRow) {
        completeEffect(db, FRESH_ATTACHMENT_EFFECT, integration.id, syncLinkId, att.id);
        if (pass) traceDetail(() => traceLedgerHit(pass, ledgerRow, { id: att.id, name: fileName, size: fileSize }, oversizeRows));
        continue;
      }

      const identity = effectIdentity(FRESH_ATTACHMENT_EFFECT, integration.id, syncLinkId, att.id);
      const priorIntent = db.getSideEffectIntent(sideEffectKey(identity));
      const download = async () => {
        if (typeof downloadUrl !== 'string' || !downloadUrl) throw new Error('Freshworks attachment has no download URL');
        assertAttachmentSize(fileSize);
        return freshClient.downloadAttachment(downloadUrl);
      };
      const freshId = Number(att.id);
      let inlineIdentity: ReturnType<typeof effectIdentity> | undefined;
      let claimed: ReturnType<AppDatabase['claimSyncedInlineAttachment']>;
      let buffer: Buffer | undefined;
      let fileHash: string | null = priorIntent?.sourceSnapshot?.fileHash ?? null;
      if (!priorIntent && Number.isSafeInteger(freshId) && freshId > 0) {
        buffer = await download();
        const hash = crypto.createHash('sha256').update(buffer).digest('hex');
        const inlineHash = INLINE_HASH_PREFIX + hash;
        claimed = db.claimSyncedInlineAttachment(syncLinkId, inlineHash, freshId);
        if (!claimed) {
          const pendingInline = effectIdentity(FRESH_INLINE_EFFECT, integration.id, syncLinkId, inlineHash);
          if (db.getSideEffectIntent(sideEffectKey(pendingInline))) inlineIdentity = pendingInline;
          fileHash = inlineIdentity ? inlineHash : REGULAR_HASH_PREFIX + hash;
          identity.sourceSnapshot = { fileHash };
        }
      }

      let jiraAttachmentId = claimed?.jira_attachment_id;
      if (!jiraAttachmentId) {
        const uploaded = await deliverFreshAttachment(db, jiraClient, jiraKey, inlineIdentity ?? identity, fileName,
          () => buffer ? Promise.resolve(buffer) : download());
        jiraAttachmentId = uploaded.id;
        db.recordSyncedAttachment(syncLinkId, jiraAttachmentId, att.id || null, uploaded.filename, fileSize, fileHash);
        if (inlineIdentity) db.completeSideEffectIntent(sideEffectKey(inlineIdentity));
      }
      db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey, freshId: freshTicket.id,
        action: 'SYNC_ATTACHMENTS', status: 'SUCCESS', triggerSource,
        message: claimed || inlineIdentity
          ? `Linked Freshworks attachment ${att.id} to existing Jira attachment ${jiraAttachmentId} on ${jiraKey}`
          : `Synced Freshworks attachment ${att.id} to Jira ${jiraKey}` });
      completeEffect(db, FRESH_ATTACHMENT_EFFECT, integration.id, syncLinkId, att.id);
      pass?.item(claimed ? 'linked to an existing Jira attachment' : 'copied', { msg: claimed
        ? `Attachment ${att.id} "${fileName}" linked to Jira attachment ${jiraAttachmentId}: the inline registry holds the same content hash`
        : `Attachment ${att.id} "${fileName}" copied to Jira ${jiraKey} as attachment ${jiraAttachmentId}`,
      data: { id: att.id, filename: fileName, size: fileSize, contentType: att.content_type, jiraAttachmentId, ...(inlineIdentity ? { completesInlineReservation: true } : {}) } });

    } catch (error) {
      if (!isAttachmentTooLarge(error)) {
        itemFailure(db, failures, error, 'SYNC_ATTACHMENTS', syncLinkId, att.id);
        pass?.item(failedReason(error), { level: 'WARN', msg: `Attachment ${att.id} "${att.name || att.file_name || 'attachment'}" not copied: ${traceErrorText(error)}`, data: { id: att.id } });
        continue;
      }
      const filename = att.name || att.file_name || 'attachment';
      skipOversized(db, syncLinkId, { key: oversizeKey('fresh', att.id), freshId: att.id, filename, size: Number(att.size) || 0 },
        { integrationId: integration.id, jiraKey, freshId: freshTicket.id, triggerSource },
        `Freshworks attachment ${att.id} "${filename}" not copied to Jira ${jiraKey}`, error);
      pass?.item('skipped (over size limit)', { msg: `Attachment ${att.id} "${filename}" not copied: over a size limit, recorded as oversize:fresh:${att.id}`,
        data: { id: att.id, filename, size: Number(att.size) || 0, error: traceErrorText(error) } });
    }
  }
  pass?.end(oversizeRows.length ? { oversizeInLedger: oversizeRows.slice(0, 20) } : undefined);
  throwSideEffectFailures(failures);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Collects human-authored text and link/card URLs from an ADF or plain-text/wiki comment body, skipping ADF metadata and media nodes. */
function collectCommentText(body: unknown): string {
  if (typeof body === 'string') return body;
  if (!body || typeof body !== 'object') return '';
  const parts: string[] = [];
  const visit = (node: any): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    // ADF media nodes are resolved separately so unresolved UUIDs never false-match attachment IDs. An external one has no
    // id: its URL and its alt text can still name an attachment.
    if (node.type === 'media') {
      if (node.attrs?.type !== 'external') return;
      if (typeof node.attrs.alt === 'string') parts.push('\n', node.attrs.alt, '\n');
    }
    if (node.type === 'hardBreak') { parts.push('\n'); return; }
    if (typeof node.text === 'string') parts.push(node.text);
    if (Array.isArray(node.marks)) {
      for (const mark of node.marks) {
        if (typeof mark?.attrs?.href === 'string') parts.push('\n', mark.attrs.href, '\n');
      }
    }
    if (typeof node.attrs?.url === 'string') parts.push('\n', node.attrs.url, '\n');
    if (typeof node.attrs?.href === 'string') parts.push('\n', node.attrs.href, '\n');
    if (Array.isArray(node.content)) {
      const isInlineParent = node.type === 'paragraph' || node.type === 'heading';
      for (const child of node.content) {
        visit(child);
        if (!isInlineParent) parts.push('\n');
      }
    }
  };
  visit(body);
  return parts.join('');
}

function decodePercentSequences(value: string): string {
  return value.replace(/(?:%[0-9A-Fa-f]{2})+/g, seq => {
    try { return decodeURIComponent(seq); } catch { return seq; }
  });
}

function containsExactId(text: string, id: string): boolean {
  if (!text || !id) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}_-])${escapeRegExp(id)}(?![\\p{L}\\p{N}_-])`, 'u').test(text);
}

function containsExactFilename(text: string, filename: string): boolean {
  if (!text || !filename) return false;
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}_.-])${escapeRegExp(filename)}(?!(?:[\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}_]))`,
    'u'
  );
  if (pattern.test(text)) return true;
  const decoded = decodePercentSequences(text);
  return decoded !== text && pattern.test(decoded);
}

/** What the comments of a Jira issue mean for its files under `syncOnlyPublicAttachments`. */
interface InternalCommentFiles {
  /** The files internal comments refer to, by attachment id and by file name. */
  ids: Set<string>;
  filenames: Set<string>;
  /** The ids of the internal comments that embed a file matching no attachment of the issue, one per such file. */
  unresolved: string[];
  /** Attachment ids that public comments and the descriptions embed; read only when something is `unresolved`. */
  publicIds: Set<string>;
}

/**
 * Finds the attachments Jira internal comments refer to, and what is public when one of their files stays unknown.
 * `pending` are the files the pass can still copy: once names and text hold all of them back, no media id is looked up.
 */
async function collectInternalCommentAttachments(
  jiraClient: JiraClient,
  issue: Awaited<ReturnType<JiraClient['getIssue']>>,
  attachments: JiraAttachment[],
  pending: JiraAttachment[],
  jiraKey: string,
  integration: IntegrationRule
): Promise<InternalCommentFiles> {
  const comments = await jiraClient.getComments(jiraKey);
  const isInternal = (c: any) => c.jsdPublic === false || isJiraCommentInternal(c, integration);

  const found: InternalCommentFiles = { ids: new Set(), filenames: new Set(), unresolved: [], publicIds: new Set() };
  const { ids, filenames } = found;
  const mediaIds = new Map<string, Promise<string | undefined>>();
  const mediaClient: Pick<JiraClient, 'getAttachmentMediaId'> = {
    // A definite refusal (404, for example) concerns this attachment only, so the others are still compared. Any other error
    // is thrown: with an unknown media id a file can cross that a later pass would hold back.
    getAttachmentMediaId: async id => {
      try {
        return await jiraClient.getAttachmentMediaId?.(id);
      } catch (err: any) {
        const status = Number(err?.response?.status ?? err?.status);
        if (!(status >= 400 && status < 500) || [401, 403, 408, 429].includes(status)) throw err;
        console.warn(`[SyncEngine] Could not resolve Jira comment media on ${jiraKey}:`, classifySyncError(err).sanitizedMessage);
        currentTrace()?.warn(`[SyncEngine] Could not resolve Jira comment media on ${jiraKey}: ${classifySyncError(err).sanitizedMessage}`);
        return undefined;
      }
    }
  };
  const mediaIdOf = (att: JiraAttachment): Promise<string | undefined> => {
    const id = String(att.id);
    if (!mediaIds.has(id)) mediaIds.set(id, mediaClient.getAttachmentMediaId(id));
    return mediaIds.get(id)!;
  };
  const lookup = async (attrs: any): Promise<JiraAttachment | undefined> => {
    try {
      return (await resolveJiraMediaAttachments(mediaClient, issue, [attrs], mediaIds)).attachments[0];
    } catch (err) {
      if (err instanceof AmbiguousMediaError) return undefined;
      throw err;
    }
  };
  /**
   * The one attachment a media node stands for, else undefined. Its alt text can be the name of another file (a user can
   * edit it), so the media id decides, and the name only when no attachment has that id and the named one's is unknown.
   */
  const resolve = async (attrs: any): Promise<JiraAttachment | undefined> => {
    const named = attrs.alt ? await lookup(attrs) : undefined;
    const namedId = named && await mediaIdOf(named);
    if (namedId && namedId === String(attrs.id).toLowerCase()) return named;
    return await lookup({ ...attrs, alt: undefined }) ?? (namedId ? undefined : named);
  };
  /** The files a document embeds. An external image is none; its URL is matched with the text of the comment. */
  const embeddedFiles = (doc: any) => collectAdfMedia(doc, true).filter(attrs => attrs.type !== 'external');

  const namedBy = (attrs: any) => attachments.filter(att => att.filename && att.filename === (attrs.alt || attrs.__fileName));
  const hold = (att: JiraAttachment) => {
    if (att.id != null) ids.add(String(att.id));
    if (att.filename) filenames.add(att.filename);
  };

  // First what needs no request: the names of the embedded files and the text of the comments.
  const internalComments = comments.filter(isInternal);
  for (const c of internalComments) {
    embeddedFiles(c.body).flatMap(namedBy).forEach(hold);

    const commentText = collectCommentText(c.body);
    if (commentText) {
      for (const att of attachments) {
        const attId = att.id != null ? String(att.id).trim() : '';
        if (attId && containsExactId(commentText, attId)) ids.add(attId);
        if (att.filename && containsExactFilename(commentText, att.filename)) filenames.add(att.filename);
      }
    }
  }
  if (pending.every(att => internalCommentReference(found, att))) return found;

  for (const c of internalComments) {
    for (const attrs of embeddedFiles(c.body)) {
      const resolved = await resolve(attrs);
      if (resolved) hold(resolved);
      // A file of the node's name counts as a match only while its media id is unknown: a known one is another file's.
      else if (!(await Promise.all(namedBy(attrs).map(mediaIdOf))).includes(undefined)) found.unresolved.push(String(c.id));
    }
  }

  if (found.unresolved.length) {
    // Only an embedded file counts as public: a file name in the text can be typed by a requester (Project Pitfalls §4). A
    // field mapped into the ticket description is as public as the Jira description.
    const publicDocs = [issue.fields?.description, jiraDescriptionDoc(issue, integration, true), jiraDescriptionDoc(issue, integration), ...comments.filter((c: any) => !isInternal(c)).map((c: any) => c.body)];
    for (const attrs of publicDocs.flatMap(embeddedFiles)) {
      const att = await resolve(attrs);
      if (att) found.publicIds.add(String(att.id));
    }
  }
  return found;
}

/**
 * How a Jira internal comment refers to `att` (`syncOnlyPublicAttachments`): by attachment id or by file name, or null
 * when it does not. An attachment of an internal comment is never copied, as it would turn public in Freshworks.
 */
function internalCommentReference(internal: { ids: Set<string>; filenames: Set<string> }, att: JiraAttachment): 'attachment id' | 'file name' | null {
  if (internal.ids.has(String(att.id))) return 'attachment id';
  return att.filename && internal.filenames.has(att.filename) ? 'file name' : null;
}

export async function syncJiraAttachmentsToFresh(
  db: AppDatabase,
  jiraKey: string,
  freshTicketId: number,
  syncLinkId: string,
  jiraClient: JiraClient,
  freshClient: FreshClient,
  integration: IntegrationRule,
  triggerSource: SyncLog['triggerSource'] = 'POLLING'
): Promise<void> {
  const issue = await jiraClient.getIssue(jiraKey);
  const attachments = issue.fields?.attachment || [];
  const pass = tracePass('Attachments (Jira → Freshworks)');
  const oversizeRows: string[] = [];
  if (attachments.length === 0) { pass?.end(); return; }

  // The comments are read only for a file without a ledger row; a file with one is never copied again.
  const pending = attachments.filter(att => !db.findSyncedAttachmentRow(syncLinkId, att.filename, att.size, undefined, att.id));
  const internal = integration?.syncOnlyPublicAttachments && pending.length
    ? await collectInternalCommentAttachments(jiraClient, issue, attachments, pending, jiraKey, integration)
    : null;
  internal?.unresolved.forEach(() => pass?.item('internal comment media unresolved'));

  const failures: unknown[] = [];
  for (const att of attachments) {
    try {
      const ledgerRow = db.findSyncedAttachmentRow(syncLinkId, att.filename, att.size, undefined, att.id);
      if (ledgerRow) {
        completeEffect(db, 'ATTACHMENT_JIRA_TO_FRESH', integration.id, syncLinkId, att.id);
        if (pass) traceDetail(() => traceLedgerHit(pass, ledgerRow, { id: att.id, name: att.filename, size: att.size }, oversizeRows));
        continue;
      }
      if (db.hasSideEffectMarker(integration.id, syncLinkId, att.filename)) {
        pass?.item('skipped (own upload from Freshworks)', { msg: `Attachment ${att.id} "${att.filename}" not copied: a reserved Freshworks to Jira delivery carries its file name as marker`,
          data: { id: att.id, filename: att.filename } });
        continue;
      }

      const referencedBy = internal ? internalCommentReference(internal, att) : null;
      if (referencedBy) {
        pass?.item('skipped (referenced by an internal comment)', { msg: `Attachment ${att.id} "${att.filename}" not copied: a Jira internal comment names its ${referencedBy} (syncOnlyPublicAttachments)`,
          data: { id: att.id, filename: att.filename, matchedBy: referencedBy } });
        continue;
      }
      // Any file of the issue can be the one an internal comment embeds without a match, unless it is embedded publicly.
      if (internal?.unresolved.length && !internal.publicIds.has(String(att.id))) {
        const message = `Jira attachment ${att.id} "${att.filename}" not copied to Freshworks #${freshTicketId}: "Only public attachments" is on, internal comment ${internal.unresolved[0]} of ${jiraKey} embeds a file that matches no attachment, and neither a public comment nor the description embeds this one`;
        // No ledger row, so the file is copied once it is embedded publicly; the entry is written once, not on every pass.
        if (!db.hasLogMessage(integration.id, jiraKey, message)) {
          db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey, freshId: freshTicketId, triggerSource,
            action: 'SYNC_ATTACHMENTS', status: 'SKIPPED', message });
        }
        pass?.item('skipped (an internal comment embeds an unmatched file)', { msg: message, data: { id: att.id, filename: att.filename } });
        continue;
      }

      const transfer = await transferJiraAttachmentWithOutcome(db, jiraClient, freshClient, integration, jiraKey, freshTicketId, syncLinkId, att, triggerSource);
      traceJiraAttachmentTransfer(pass, att, freshTicketId, transfer);
    } catch (error) {
      itemFailure(db, failures, error, 'SYNC_ATTACHMENTS', syncLinkId, att.id);
      pass?.item(failedReason(error), { level: 'WARN', msg: `Attachment ${att.id} "${att.filename}" not copied: ${traceErrorText(error)}`, data: { id: att.id } });
    }
  }
  pass?.end({ syncOnlyPublicAttachments: Boolean(integration?.syncOnlyPublicAttachments), ...(oversizeRows.length ? { oversizeInLedger: oversizeRows.slice(0, 20) } : {}) });
  throwSideEffectFailures(failures);
}

/**
 * Transfers one Jira attachment to Freshworks as a private note and records it with the Freshworks attachment id
 * and the `inline:sha:` content hash. That hash is the key under which an image of the same content, coming back
 * inside a Freshworks description, resolves to this Jira attachment instead of being uploaded again.
 * Returns the Freshworks attachment id, or null when it is unknown (a recovered note whose listing carries no attachments)
 * or the file is over a size limit (then it is recorded once by skipOversized and never tried again).
 */
export async function transferJiraAttachmentToFresh(
  db: AppDatabase,
  jiraClient: JiraClient,
  freshClient: FreshClient,
  integration: IntegrationRule,
  jiraKey: string,
  freshTicketId: number,
  syncLinkId: string,
  att: JiraAttachment,
  triggerSource: SyncLog['triggerSource'] = 'POLLING'
): Promise<number | null> {
  return (await transferJiraAttachmentWithOutcome(db, jiraClient, freshClient, integration, jiraKey, freshTicketId, syncLinkId, att, triggerSource)).freshId;
}

/** What {@link transferJiraAttachmentWithOutcome} did with one file: the passes count it and the trace names it. */
export type JiraAttachmentTransfer =
  | { outcome: 'copied'; freshId: number | null }
  | { outcome: 'oversize in ledger'; freshId: null; ledger: string }
  | { outcome: 'oversize'; freshId: null; ledger: string; error: unknown };

/**
 * The decision of {@link transferJiraAttachmentToFresh} with its outcome: copied (with the Freshworks attachment id when
 * known), skipped because the ledger holds its `oversize:` row from an earlier run, or skipped now for its size (recorded
 * once by skipOversized). `transferJiraAttachmentToFresh` delegates to it; it writes no trace line itself.
 */
export async function transferJiraAttachmentWithOutcome(
  db: AppDatabase,
  jiraClient: JiraClient,
  freshClient: FreshClient,
  integration: IntegrationRule,
  jiraKey: string,
  freshTicketId: number,
  syncLinkId: string,
  att: JiraAttachment,
  triggerSource: SyncLog['triggerSource'] = 'POLLING'
): Promise<JiraAttachmentTransfer> {
  const oversize = oversizeKey('jira', att.id);
  if (db.isAttachmentSynced(syncLinkId, att.filename, att.size, oversize)) return { outcome: 'oversize in ledger', freshId: null, ledger: oversize };
  let fileBuffer: Buffer | undefined;
  let tooLarge: unknown;
  const identity = effectIdentity('ATTACHMENT_JIRA_TO_FRESH', integration.id, syncLinkId, att.id);
  const result = await deliverSideEffect({ db, identity,
    find: async () => (await freshClient.getConversations(freshTicketId)).filter(item =>
      String(item.body || '').includes(identity.marker) || String(item.body_text || '').includes(identity.marker)),
    prepare: async () => {
      requireMarkerlessTargetBot(db, integration, 'FRESH');
      if (!att.content) throw new Error('Jira attachment has no download URL');
      assertAttachmentSize(att.size);
      fileBuffer = await jiraClient.downloadAttachment(att.content);
    },
    create: async () => {
      return freshClient.addAttachmentAsNote(freshTicketId, att.filename, fileBuffer!,
        `Attachment from Jira: ${escapeHtml(att.filename)}${integration.technicalSignaturesEnabled === false ? '' : `<br/>${identity.marker}`}`);
    }
  }).catch((error: unknown) => { if (!isAttachmentTooLarge(error)) throw error; tooLarge = error; });
  if (tooLarge) {
    skipOversized(db, syncLinkId, { key: oversize, jiraId: att.id, filename: att.filename, size: att.size },
      { integrationId: integration.id, jiraKey, freshId: freshTicketId, triggerSource },
      `Jira attachment ${att.id} "${att.filename}" not copied to Freshworks #${freshTicketId}`, tooLarge);
    return { outcome: 'oversize', freshId: null, ledger: oversize, error: tooLarge };
  }
  const noteAttachments: any[] = (result?.conversation ?? result)?.attachments ?? [];
  const named = noteAttachments.filter(item => comparableFilename(String(item?.name ?? '')) === comparableFilename(att.filename));
  const freshAttachmentId = Number((noteAttachments.length === 1 ? noteAttachments[0] : named.length === 1 ? named[0] : undefined)?.id);
  const contentHash = fileBuffer ? `inline:sha:${crypto.createHash('sha256').update(fileBuffer).digest('hex')}` : null;
  db.recordSyncedAttachment(syncLinkId, att.id, Number.isSafeInteger(freshAttachmentId) && freshAttachmentId > 0 ? freshAttachmentId : null, att.filename, att.size, contentHash);
  db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey, freshId: freshTicketId,
    action: 'SYNC_ATTACHMENTS', status: 'SUCCESS', triggerSource, message: `Synced Jira attachment ${att.id} to Freshworks #${freshTicketId}` });
  completeEffect(db, 'ATTACHMENT_JIRA_TO_FRESH', integration.id, syncLinkId, att.id);
  return { outcome: 'copied', freshId: Number.isSafeInteger(freshAttachmentId) && freshAttachmentId > 0 ? freshAttachmentId : null };
}

/**
 * Counts one transfer on a pass, with its line: copied, or skipped for its size (now, or from the ledger of an earlier
 * run, Project Pitfalls §44). Trace only; `pass` is the caller's own tally, never handed to the transfer.
 */
export function traceJiraAttachmentTransfer(pass: TracePass | undefined, att: JiraAttachment, freshTicketId: number, result: JiraAttachmentTransfer): void {
  if (!pass) return;
  const file = { id: att.id, filename: att.filename, size: att.size };
  if (result.outcome === 'oversize in ledger') {
    pass.item('skipped (over size limit, in ledger)', { msg: `Attachment ${att.id} "${att.filename}" not copied: in ledger as ${result.ledger}`, data: { ...file, ledger: result.ledger } });
  } else if (result.outcome === 'oversize') {
    pass.item('skipped (over size limit)', { msg: `Attachment ${att.id} "${att.filename}" not copied: over a size limit, recorded as ${result.ledger}`,
      data: { ...file, error: traceErrorText(result.error) } });
  } else {
    pass.item('copied', { msg: `Attachment ${att.id} "${att.filename}" copied to Freshworks #${freshTicketId} as a private note`,
      data: { ...file, mimeType: att.mimeType, freshAttachmentId: result.freshId } });
  }
}
