import crypto from 'node:crypto';
import type { AppDatabase } from '../../db/database.js';
import type { JiraClient } from '../jira/jiraClient.js';
import type { FreshClient } from '../freshservice/freshClient.js';
import type { FreshAttachment, FreshTicket, IntegrationRule, JiraAttachment, SyncLog } from '../../types/index.js';
import { InlineImageService, type InlineImageRegistry } from './inlineImageService.js';
import { deliverSideEffect, recoveryAttachmentFilename, sideEffectKey, throwSideEffectFailures } from './sideEffectRecovery.js';
import { AmbiguousMediaError, collectAdfMedia, comparableFilename, isTransientError, resolveJiraMediaAttachments } from './inlineMediaEmbedding.js';
import { isJiraCommentInternal } from './commentSync.js';
import { classifySyncError } from '../queue/errorClassifier.js';
import { currentTrace } from '../trace/traceContext.js';
import { assertAttachmentSize, isAttachmentTooLarge } from '../http/attachmentDownloader.js';
import { completeEffect, effectIdentity, escapeHtml, itemFailure, requireMarkerlessTargetBot } from './sideEffectHelpers.js';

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
  return {
    find: (key, freshId) => {
      const filename = db.getSyncedAttachmentName(syncLinkId, key, freshId);
      if (filename) {
        db.completeSideEffectIntent(sideEffectKey(effect(key, freshId)));
        return filename;
      }
      return findRegular(key, freshId)?.file_name;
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
  const excludedIds = new Set<string>();
  const attachments = new Map((freshTicket.attachments ?? []).map(att => [String(att.id), att]));
  for (const conversation of conversations) {
    // Private or unknown-visibility notes travel only with syncInternalNotes, mirroring comment sync.
    const excluded = (conversation.private !== false && !integration.syncInternalNotes) ||
      (botId && Number(conversation.user_id) === Number(botId)) ||
      InlineImageService.isPairingComment(conversation.body || '') ||
      InlineImageService.isPairingComment(conversation.body_text || '');
    for (const att of (conversation.attachments ?? []) as FreshAttachment[]) {
      if (excluded) excludedIds.add(String(att.id));
      else attachments.set(String(att.id), att);
    }
  }
  const failures: unknown[] = [];
  for (const [id, att] of attachments) {
    if (excludedIds.has(id)) continue;
    try {
      const fileName = att.name || att.file_name || 'attachment';
      const fileSize = Number(att.size) || 0;
      const downloadUrl = att.attachment_url || att.content_url || att.url;

      if (db.isAttachmentSynced(syncLinkId, fileName, fileSize, inlineIdKey(att.id), undefined, att.id)) {
        completeEffect(db, FRESH_ATTACHMENT_EFFECT, integration.id, syncLinkId, att.id);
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

    } catch (error) {
      if (!isAttachmentTooLarge(error)) { itemFailure(db, failures, error, 'SYNC_ATTACHMENTS', syncLinkId, att.id); continue; }
      const filename = att.name || att.file_name || 'attachment';
      skipOversized(db, syncLinkId, { key: oversizeKey('fresh', att.id), freshId: att.id, filename, size: Number(att.size) || 0 },
        { integrationId: integration.id, jiraKey, freshId: freshTicket.id, triggerSource },
        `Freshworks attachment ${att.id} "${filename}" not copied to Jira ${jiraKey}`, error);
    }
  }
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
    // ADF media nodes are resolved separately so unresolved UUIDs never false-match attachment IDs.
    if (node.type === 'media') return;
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

/** Identifies attachment IDs and filenames referenced by Jira internal comments. */
async function collectInternalCommentAttachments(
  jiraClient: JiraClient,
  issue: Awaited<ReturnType<JiraClient['getIssue']>>,
  attachments: JiraAttachment[],
  jiraKey: string,
  integration: IntegrationRule
): Promise<{ ids: Set<string>; filenames: Set<string> }> {
  const comments = await jiraClient.getComments(jiraKey);
  const internalComments = comments.filter((c: any) =>
    c.jsdPublic === false || isJiraCommentInternal(c, integration)
  );

  const ids = new Set<string>();
  const filenames = new Set<string>();
  const attachmentMediaIds = new Map<string, Promise<string | undefined>>();
  const mediaClient: Pick<JiraClient, 'getAttachmentMediaId'> = typeof jiraClient.getAttachmentMediaId === 'function'
    ? jiraClient
    : { getAttachmentMediaId: async () => undefined };

  for (const c of internalComments) {
    for (const attrs of collectAdfMedia(c.body)) {
      try {
        const resolved = await resolveJiraMediaAttachments(mediaClient, issue, [attrs], attachmentMediaIds);
        for (const att of resolved.attachments) {
          if (att.id != null) ids.add(String(att.id));
          if (att.filename) filenames.add(att.filename);
        }
      } catch (err: any) {
        if (!(err instanceof AmbiguousMediaError)) {
          const status = Number(err?.response?.status ?? err?.status);
          if (isTransientError(err) || status === 401 || status === 403) throw err;
          console.warn(`[SyncEngine] Could not resolve Jira internal comment media on ${jiraKey}:`, classifySyncError(err).sanitizedMessage);
          currentTrace()?.warn(`[SyncEngine] Could not resolve Jira internal comment media on ${jiraKey}: ${classifySyncError(err).sanitizedMessage}`);
        }
      }

      const mediaFilename = typeof attrs.alt === 'string' && attrs.alt
        ? attrs.alt
        : typeof attrs.__fileName === 'string' && attrs.__fileName
          ? attrs.__fileName
          : undefined;
      if (mediaFilename) {
        filenames.add(mediaFilename);
        for (const att of attachments) {
          if (att.filename === mediaFilename && att.id != null) ids.add(String(att.id));
        }
      }
      if (attrs.id != null) {
        for (const att of attachments) {
          if (String(att.id) === String(attrs.id)) {
            ids.add(String(att.id));
            if (att.filename) filenames.add(att.filename);
          }
        }
      }
    }

    const commentText = collectCommentText(c.body);
    if (commentText) {
      for (const att of attachments) {
        const attId = att.id != null ? String(att.id).trim() : '';
        if (attId && containsExactId(commentText, attId)) ids.add(attId);
        if (att.filename && containsExactFilename(commentText, att.filename)) filenames.add(att.filename);
      }
    }
  }

  return { ids, filenames };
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
  if (attachments.length === 0) return;

  const internal = integration?.syncOnlyPublicAttachments
    ? await collectInternalCommentAttachments(jiraClient, issue, attachments, jiraKey, integration)
    : null;

  const failures: unknown[] = [];
  for (const att of attachments) {
    try {
      if (db.isAttachmentSynced(syncLinkId, att.filename, att.size, undefined, att.id)) { completeEffect(db, 'ATTACHMENT_JIRA_TO_FRESH', integration.id, syncLinkId, att.id); continue; }
      if (db.hasSideEffectMarker(integration.id, syncLinkId, att.filename)) continue;

      if (internal && (internal.ids.has(String(att.id)) || (att.filename && internal.filenames.has(att.filename)))) {
        continue;
      }

      await transferJiraAttachmentToFresh(db, jiraClient, freshClient, integration, jiraKey, freshTicketId, syncLinkId, att, triggerSource);
    } catch (error) { itemFailure(db, failures, error, 'SYNC_ATTACHMENTS', syncLinkId, att.id); }
  }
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
  const oversize = oversizeKey('jira', att.id);
  if (db.isAttachmentSynced(syncLinkId, att.filename, att.size, oversize)) return null;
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
    return null;
  }
  const noteAttachments: any[] = (result?.conversation ?? result)?.attachments ?? [];
  const named = noteAttachments.filter(item => comparableFilename(String(item?.name ?? '')) === comparableFilename(att.filename));
  const freshAttachmentId = Number((noteAttachments.length === 1 ? noteAttachments[0] : named.length === 1 ? named[0] : undefined)?.id);
  const contentHash = fileBuffer ? `inline:sha:${crypto.createHash('sha256').update(fileBuffer).digest('hex')}` : null;
  db.recordSyncedAttachment(syncLinkId, att.id, Number.isSafeInteger(freshAttachmentId) && freshAttachmentId > 0 ? freshAttachmentId : null, att.filename, att.size, contentHash);
  db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey, freshId: freshTicketId,
    action: 'SYNC_ATTACHMENTS', status: 'SUCCESS', triggerSource, message: `Synced Jira attachment ${att.id} to Freshworks #${freshTicketId}` });
  completeEffect(db, 'ATTACHMENT_JIRA_TO_FRESH', integration.id, syncLinkId, att.id);
  return Number.isSafeInteger(freshAttachmentId) && freshAttachmentId > 0 ? freshAttachmentId : null;
}
