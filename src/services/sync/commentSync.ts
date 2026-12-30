import crypto from 'node:crypto';
import type { AppDatabase, CommentSource } from '../../db/database.js';
import type { JiraClient } from '../jira/jiraClient.js';
import type { FreshClient } from '../freshservice/freshClient.js';
import { adfToHtml, adfToText, htmlToAdf, textToAdf } from '../jira/adfHelper.js';
import type { IntegrationRule, SyncLog } from '../../types/index.js';
import { InlineImageService } from './inlineImageService.js';
import { deliverSideEffect, sideEffectKey, throwSideEffectFailures } from './sideEffectRecovery.js';
import { completeEffect, effectIdentity, escapeHtml, itemFailure, requireMarkerlessTargetBot } from './sideEffectHelpers.js';
import { inlineImageRegistry } from './attachmentSync.js';
import { collectAdfMedia, comparableFilename, embedInlineMedia, resolveInlineMediaIds, resolveJiraMediaAttachments, unescapeHtml } from './inlineMediaEmbedding.js';
import { renderTemplate } from './textTemplate.js';
import { commentVisibilityBlock, isFreshConversationPrivate, jiraCommentImagesBlock, jiraCommentVisibility, type CommentVisibilityBlock } from './contentVisibility.js';
import { assertAttachmentSize, isAttachmentTooLarge } from '../http/attachmentDownloader.js';
import { currentTrace } from '../trace/traceContext.js';
import { tracePass, type TracePass } from '../trace/tracePass.js';
import { traceDetail } from './handlerSteps.js';

/** Comment and note delivery: Jira comments to Freshworks notes, Freshworks conversations to Jira comments. */

/** Age after which a Freshdesk same-note upload of unknown outcome that left no new file on the note is repeated. */
const FRESH_NOTE_UPLOAD_RELEASE_MS = 5 * 60_000;
/** Statuses with which Freshworks definitively rejects a note with files; an image it rejects stays a text placeholder. */
const FRESH_NOTE_UPLOAD_REJECTIONS = [400, 413, 422];
/** What the copy of a deleted comment says (`onCommentDelete`). */
const DELETED_COMMENT_TEXT = '[Original comment deleted]';

/** Content hash of a Jira comment as kept in `synced_comments`: MD5 of its plain text. */
export function jiraCommentHash(comment: { body?: unknown }): string {
  return crypto.createHash('md5').update(adfToText(comment.body)).digest('hex');
}

/** Plain text of a Freshworks conversation; without body_text it is derived from the HTML, with images omitted. */
function freshNoteText(conv: { body?: string | null; body_text?: string | null }): string {
  return conv.body_text || adfToText(htmlToAdf((conv.body || '').replace(/<img\b[^>]*>/gi, '[Image omitted]'))).trim();
}

/** Content hash of a Freshworks conversation as kept in `synced_comments`: MD5 of its plain text. */
export function freshNoteHash(conv: { body?: string | null; body_text?: string | null }): string {
  return crypto.createHash('md5').update(freshNoteText(conv)).digest('hex');
}

export async function syncJiraCommentsToFresh(
  db: AppDatabase,
  jiraKey: string,
  freshTicketId: number,
  syncLinkId: string,
  jiraClient: JiraClient,
  freshClient: FreshClient,
  integration: IntegrationRule,
  triggerSource: SyncLog['triggerSource'] = 'POLLING'
): Promise<void> {
  const comments = await jiraClient.getComments(jiraKey);
  const jiraConfig = integration.jiraConnectionId ? db.getJiraConnectionConfig(integration.jiraConnectionId) : null;
  const failures: unknown[] = [];
  const pass = tracePass('Comments (Jira → Freshworks)');
  const attachmentMediaIds = new Map<string, Promise<string | undefined>>();
  // A comment delivered as text only is appended once more, so its images are uploaded to the note one by one.
  const queue = [...comments];
  const textFirst = new Set<string>();
  for (const comment of queue) {
    try {
      // Our own target copies (bot-authored or marker-bearing) must never count as a source edit, so the
      // synced-row check follows the bot and pairing filters.
      const syncedRow = db.getSyncedComment(syncLinkId, comment.id);
      if (syncedRow) completeEffect(db, 'COMMENT_JIRA_TO_FRESH', integration.id, syncLinkId, comment.id);
      const skip = jiraCommentSkipReason(comment, jiraConfig?.serviceAccountId, integration);
      if (skip !== null) {
        pass?.item(`skipped (${skip})`, detailOf(() => ({ msg: `Jira comment ${comment.id} not copied: ${jiraSkipExplanation(skip, comment, integration)}`, data: { reason: skip } })));
        continue;
      }

      const isInternal = isJiraCommentInternal(comment, integration);
      const { header, source: headerSource } = renderCommentHeaderWithSource(integration, 'JIRA_TO_FRESH',
        { author: comment.author?.displayName || 'Jira User', created: comment.created, jiraKey, freshId: freshTicketId });
      const marker = InlineImageService.createCommentMarker('JIRA', integration.id, syncLinkId, comment.id);
      const noteBody = renderFreshNoteBody(comment, header, marker, integration);

      const contentHash = jiraCommentHash(comment);
      const media = collectAdfMedia(comment.body);
      const inlineBlocked = jiraCommentImagesBlock(integration, isInternal);
      const inlineAllowed = inlineBlocked === null;
      const unchanged = syncedRow?.contentHash === contentHash;
      if (syncedRow && unchanged && (!media.length || !inlineAllowed || syncedRow.inlineMediaComplete === true)) { pass?.item('already copied'); continue; }
      // Seen without a copy (a manual link's existing comment): never delivered, so neither edits nor visibility apply.
      if (syncedRow && syncedRow.freshNoteId == null) {
        pass?.item('seen without a copy', detailOf(() => ({ msg: `Jira comment ${comment.id}: seen without a copy (a manual link's existing comment); nothing to edit` })));
        continue;
      }
      if (syncedRow && isInternal && syncedRow.targetPrivate !== true) {
        db.updateSyncedCommentHash(syncedRow.id, contentHash);
        db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey, freshId: freshTicketId,
          action: 'SYNC_COMMENTS', status: 'SKIPPED', triggerSource,
          message: `Jira comment ${comment.id}: visibility tightened (or unknown for older rows); edit not propagated to a possibly public copy` });
        pass?.item('visibility tightened', detailOf(() => ({ msg: `Jira comment ${comment.id}: internal now, but its Freshworks copy ${syncedRow.targetPrivate === false ? 'is public' : 'has unknown visibility'}; edit not propagated` })));
        continue;
      }
      traceDetail(trace => {
        trace.debug(`Jira comment ${comment.id}: header from ${headerSource}`, { header, source: headerSource });
        if (media.length && inlineBlocked !== null) trace.debug(`Jira comment ${comment.id}: inline images not embedded: ${inlineBlocked}`, { images: media.length });
      });

      let conversations: any[] = [];
      const attachments: any[] = [];
      const mediaAttachments = new Map<any, any>();
      if (inlineAllowed && media.length) {
        const issue = await jiraClient.getIssue(jiraKey);
        // Resolve each native node independently: neither literal placeholders nor a shared filename
        // are allowed to choose the source file for another media node.
        for (const attrs of media) {
          const resolved = await resolveJiraMediaAttachments(jiraClient, issue, [attrs], attachmentMediaIds);
          const attachment = resolved.attachments[0];
          if (!attachment) continue;
          mediaAttachments.set(attrs, attachment);
          if (!attachments.some(item => String(item.id) === String(attachment.id))) attachments.push(attachment);
        }
        conversations = await freshClient.getConversations(freshTicketId);
      }
      const destinations = new Map<string, any>();
      const targetPrivate = syncedRow ? syncedRow.targetPrivate === true : isInternal;
      const safe = (id: number): any | undefined => {
        const owners = conversations.filter(note => note.attachments?.some((att: any) => Number(att.id) === id));
        if (!owners.length || owners.some(note => targetPrivate ? typeof note.private !== 'boolean' : note.private !== false)) return undefined;
        return owners.flatMap(note => note.attachments || []).find(att => Number(att.id) === id);
      };
      for (const att of attachments) {
        for (const id of db.getSyncedFreshAttachmentCandidates(syncLinkId, String(att.id))) {
          const candidate = safe(id);
          if (candidate) { destinations.set(String(att.id), candidate); break; }
        }
      }
      const missing = attachments.filter(att => !destinations.has(String(att.id)) &&
        !(targetPrivate && db.isAttachmentSynced(syncLinkId, att.filename, att.size, undefined, String(att.id)) &&
          !db.getSyncedFreshAttachmentCandidates(syncLinkId, String(att.id)).length));
      const fileHashes = new Map<string, string>();
      let files: Array<{ filename: string; buffer: Buffer }> = [];
      const download = async (selected = missing) => {
        // All sizes first, so no other file is downloaded for a note that will not carry it.
        for (const att of selected) assertAttachmentSize(att.size);
        files = await Promise.all(selected.map(async att => {
          if (!att.content) throw new Error('Jira comment attachment has no download URL');
          const buffer = await jiraClient.downloadAttachment(att.content);
          fileHashes.set(String(att.id), `inline:sha:${crypto.createHash('sha256').update(buffer).digest('hex')}`);
          return { filename: att.filename, buffer };
        }));
      };
      const remember = (note: any, uploaded: any[]) => {
        for (const att of uploaded) {
          const named = (note?.attachments || []).filter((item: any) => comparableFilename(String(item.name ?? item.file_name ?? '')) === comparableFilename(att.filename));
          const uniqueSourceName = uploaded.filter(item => comparableFilename(item.filename) === comparableFilename(att.filename)).length === 1;
          const match = named.length === 1 && uniqueSourceName ? named[0] : uploaded.length === 1 && note?.attachments?.length === 1 ? note.attachments[0] : undefined;
          if (!match || !Number.isSafeInteger(Number(match.id)) || Number(match.id) <= 0) {
            if (!db.isAttachmentSynced(syncLinkId, att.filename, att.size, undefined, String(att.id))) {
              db.recordSyncedAttachment(syncLinkId, String(att.id), null, att.filename, att.size, fileHashes.get(String(att.id)) ?? null);
            }
            continue;
          }
          destinations.set(String(att.id), match);
          if (!db.getSyncedFreshAttachmentCandidates(syncLinkId, String(att.id)).includes(Number(match.id))) {
            db.recordSyncedAttachment(syncLinkId, String(att.id), Number(match.id), att.filename, att.size, fileHashes.get(String(att.id)) ?? null);
          }
        }
      };
      const skipDeletedNote = (rowId: number | undefined, noteId: unknown) => {
        if (rowId) db.updateSyncedCommentHash(rowId, contentHash);
        db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey, freshId: freshTicketId,
          action: 'SYNC_COMMENTS', status: 'SKIPPED', triggerSource,
          message: `Freshworks note ${noteId} for Jira comment ${comment.id} no longer exists; edit not propagated` });
        // The hash is recorded, so this is written once per deletion: a no-op explains it.
        pass?.item('target note deleted', detailOf(() => ({ level: 'INFO', msg: `Jira comment ${comment.id}: Freshworks note ${noteId} no longer exists; not recreated, edit not propagated` })));
      };
      let note: any;
      // Inline images refused for this comment: the comment is counted once, under 'images placeholder kept'.
      const placeholdersKept: string[] = [];
      if (syncedRow) {
        if (!conversations.length) conversations = await freshClient.getConversations(freshTicketId);
        note = conversations.find(item => Number(item.id) === syncedRow.freshNoteId);
        if (!note) {
          // Never recreate a deleted target comment. The hash is not updated here, so the next sweep finds it again: DEBUG.
          pass?.item('target note deleted', detailOf(() => ({ msg: `Jira comment ${comment.id}: Freshworks note ${syncedRow.freshNoteId} not found on the ticket; not recreated` })));
          continue;
        }
        if (attachments.length && note.private !== targetPrivate) {
          // Only files that were sent with the note can be on it; a row for an image never sent would keep it from being copied at all.
          if (syncedRow.inlineMediaComplete === false) remember(note, missing);
          db.setSyncedCommentInlineMediaComplete(syncedRow.id, true);
          completeEffect(db, 'COMMENT_JIRA_TO_FRESH', integration.id, syncLinkId, comment.id);
          // Recorded as complete, so this is written once: a no-op explains it.
          pass?.item('note visibility differs, images not embedded', detailOf(() => ({ level: 'INFO',
            msg: `Jira comment ${comment.id}: Freshworks note ${note.id} is ${note.private === true ? 'private' : note.private === false ? 'public' : 'of unknown visibility'}, expected ${targetPrivate ? 'private' : 'public'}; images not embedded`,
            data: { images: attachments.length } })));
          continue;
        }
        // Recovery must not overwrite a later destination edit. Legacy rows receive the same guard. A note this run just
        // delivered as text only has no such edit, whatever Freshworks changed in its markup.
        if (unchanged && !textFirst.has(String(comment.id)) && !equivalentFreshNoteBodies(note.body, noteBody)) {
          const alreadyEmbedded = renderFreshNoteBodyWithMedia(comment, header, marker, integration, mediaAttachments, destinations, freshClient);
          if (equivalentFreshNoteBodies(note.body, alreadyEmbedded)) {
            db.setSyncedCommentInlineMediaComplete(syncedRow.id, true);
            pass?.item('images already embedded', detailOf(() => ({ msg: `Jira comment ${comment.id}: Freshworks note ${note.id} already carries the images; marked complete` })));
          } else {
            // Repeated by every sweep while the images are incomplete: DEBUG. Images can stay out of the note without a log (§44).
            pass?.item('target note edited', detailOf(() => ({ msg: `Jira comment ${comment.id}: Freshworks note ${note.id} was edited after delivery; recovery does not overwrite it, so images not on it stay out (no SKIPPED log)` })));
          }
          continue;
        }
        // Own note uploads can recover a crash before attachment rows were committed. Only the
        // recorded pending target note qualifies, never a legacy delivery or an edited source file.
        // false means the files were sent with the new note. A note whose images are uploaded one by one keeps NULL: each
        // image is bound by its own reserved upload below, never to another file that happens to be on the note.
        if (unchanged && syncedRow.inlineMediaComplete === false) remember(note, missing);
        // An image delivered another way meanwhile (the standalone pass) needs no upload, so none stays reserved.
        for (const att of attachments) {
          if (!destinations.has(String(att.id))) continue;
          db.deleteUnacceptedSideEffectIntent(sideEffectKey(effectIdentity('COMMENT_INLINE_JIRA_TO_FRESH', integration.id, syncLinkId, `${comment.id}:${att.id}`)));
          completeEffect(db, 'COMMENT_INLINE_JIRA_TO_FRESH', integration.id, syncLinkId, `${comment.id}:${att.id}`);
        }
        const stillMissing = missing.filter(att => !destinations.has(String(att.id)));
        let noteGone = false;
        for (const att of stillMissing) {
          const uploadMarker = InlineImageService.createCommentMarker('JIRA', integration.id, syncLinkId, `${comment.id}:inline:${att.id}`);
          const inlineIdentity = effectIdentity('COMMENT_INLINE_JIRA_TO_FRESH', integration.id, syncLinkId, `${comment.id}:${att.id}`);
          const pending = db.getSideEffectIntent(sideEffectKey(inlineIdentity));
          // Freshdesk and Freshservice append the files of a multipart update to the note itself, so no
          // marker-only note is posted. Only a pending intent left by the earlier marker-note delivery
          // (its marker equals uploadMarker) is still recovered by its marker note below.
          if (pending?.marker !== uploadMarker) {
            // The note's attachment IDs are persisted before the upload: only a file that appeared afterwards
            // and is not recorded for another item can be this upload.
            const before: number[] = Array.isArray(pending?.sourceSnapshot?.before) ? pending.sourceSnapshot.before.map(Number)
              : (note.attachments || []).map((item: any) => Number(item.id));
            const added = (item: any): any[] => (item?.attachments || []).filter((file: any) => !before.includes(Number(file.id)) &&
              !db.isFreshAttachmentRecordedForOther(syncLinkId, Number(file.id), String(att.id)));
            // An applied upload binds the sole new file whatever its stored name (the name only disambiguates
            // several); an upload of unknown outcome binds a new file only when its name matches the source.
            const own = (item: any, applied: boolean): any[] => {
              const named = added(item).filter((file: any) => comparableFilename(String(file.name ?? file.file_name ?? '')) === comparableFilename(att.filename));
              return named.length || !applied ? named : added(item);
            };
            const current = async () => (await freshClient.getConversations(freshTicketId)).find(item => Number(item.id) === Number(note.id));
            let reserved = pending;
            let reread: any;
            if (reserved && !reserved.remoteResult) {
              // A failed listing propagates, so it never releases the reservation.
              reread = await current();
              // The request never reached the note: after the delay no new file exists (or the note is gone),
              // so the upload is repeated. A new file under another name, or a note listed without its
              // attachments, keeps the reservation (fail closed).
              if (Date.now() - Date.parse(reserved.createdAt ?? '') >= FRESH_NOTE_UPLOAD_RELEASE_MS &&
                  (!reread || Array.isArray(reread.attachments)) && !added(reread).length) {
                db.deleteUnacceptedSideEffectIntent(sideEffectKey(inlineIdentity));
                if (!reread) { noteGone = true; break; }
                reserved = null;
              }
            }
            let rejected: string | undefined;
            const uploaded = await deliverSideEffect<any>({ db,
              // No marker is posted, so the reservation names what an operator has to inspect.
              identity: { ...inlineIdentity, marker: reserved?.marker ?? `attachment "${att.filename}" on Freshworks note ${note.id} of ticket ${freshTicketId}`,
                sourceSnapshot: { noteId: Number(note.id), before } },
              // One entry per candidate, so an ambiguous note fails closed inside deliverSideEffect.
              find: async () => reserved ? own(reread, false).map(() => reread) : [],
              prepare: async () => { requireMarkerlessTargetBot(db, integration, 'FRESH'); await download([att]); },
              create: () => freshClient.updateNote(Number(note.id), noteBody, files).catch((error: any) => {
                const status = error?.response?.status;
                noteGone = status === 404;
                if (FRESH_NOTE_UPLOAD_REJECTIONS.includes(status)) rejected = `Freshworks rejected inline image "${att.filename}" (HTTP ${status})`;
                throw error;
              })
            }).catch((error: unknown) => {
              // Over the download cap: nothing was sent or reserved.
              if (!rejected && isAttachmentTooLarge(error)) rejected = `inline image "${att.filename}" is over the download size limit`;
              if (!noteGone && !rejected) throw error;
            });
            if (noteGone) break; // deliverSideEffect already released the reservation.
            if (rejected) {
              // Definitive rejection (size limit and the like): deliverSideEffect released the reservation and no
              // ledger row is written, so the placeholder stays and the standalone attachment pass is not suppressed.
              db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey, freshId: freshTicketId,
                action: 'SYNC_COMMENTS', status: 'SKIPPED', triggerSource,
                message: `Jira comment ${comment.id}: ${rejected}; text placeholder kept` });
              if (pass) placeholdersKept.push(rejected);
              continue;
            }
            const target = Array.isArray(uploaded?.attachments) && typeof uploaded.private === 'boolean' ? uploaded : await current();
            if (!target || target.private !== targetPrivate) throw new Error('Cannot verify recovered comment image upload visibility');
            // An unknown outcome gets here only through find(), whose candidate already matched by name.
            const mine = own(target, true);
            if (mine.length > 1) throw new Error(`Multiple attachments of Freshworks note ${note.id} match Jira attachment ${att.id}; operator reconciliation required`);
            remember({ attachments: mine }, [att]);
            note = { ...note, attachments: target.attachments };
            completeEffect(db, 'COMMENT_INLINE_JIRA_TO_FRESH', integration.id, syncLinkId, `${comment.id}:${att.id}`);
            continue;
          }
          const uploaded = await deliverSideEffect({ db,
            identity: effectIdentity('COMMENT_INLINE_JIRA_TO_FRESH', integration.id, syncLinkId, `${comment.id}:${att.id}`, uploadMarker),
            find: async () => (await freshClient.getConversations(freshTicketId)).filter(item =>
              item.private === targetPrivate && String(item.body || item.body_text || '').includes(uploadMarker)),
            prepare: async () => { requireMarkerlessTargetBot(db, integration, 'FRESH'); await download([att]); },
            create: () => freshClient.addNote(freshTicketId, escapeHtml(uploadMarker), targetPrivate,
              files)
          });
          const recovered = uploaded.attachments ? uploaded : (await freshClient.getConversations(freshTicketId)).find(item => Number(item.id) === Number(uploaded.id));
          if (!recovered || recovered.private !== targetPrivate) throw new Error('Cannot verify recovered comment image upload visibility');
          remember(recovered, [att]);
          completeEffect(db, 'COMMENT_INLINE_JIRA_TO_FRESH', integration.id, syncLinkId, `${comment.id}:${att.id}`);
        }
        if (noteGone) { skipDeletedNote(syncedRow.id, Number(note.id)); continue; }
      } else {
        // The images go with the new note. When they cannot (one is over the download cap, or Freshworks refuses the
        // request: its limit counts all files of a note), the text is delivered alone and the images follow one by one.
        let textOnly = false;
        const deliver = () => deliverSideEffect<any>({ db,
          identity: effectIdentity('COMMENT_JIRA_TO_FRESH', integration.id, syncLinkId, comment.id, marker),
          find: async () => (await freshClient.getConversations(freshTicketId)).filter(item =>
            String(item.body || '').includes(marker) || String(item.body_text || '').includes(marker)),
          prepare: async () => { requireMarkerlessTargetBot(db, integration, 'FRESH'); if (!textOnly) await download(); },
          create: () => freshClient.addNote(freshTicketId, noteBody, isInternal, textOnly ? [] : files)
        });
        try { note = await deliver(); }
        catch (error: any) {
          if (!missing.length || !(isAttachmentTooLarge(error) || FRESH_NOTE_UPLOAD_REJECTIONS.includes(error?.response?.status))) throw error;
          textOnly = true;
          note = await deliver();
        }
        if (!note?.attachments && attachments.length) note = (await freshClient.getConversations(freshTicketId)).find(item => Number(item.id) === Number(note.id)) ?? note;
        if (attachments.length && !note?.id) throw new Error('Delivered Freshworks comment has no recoverable note identity');
        // Store the target identity before the follow-up edit. NULL/false completion is replayable.
        db.recordSyncedComment(syncLinkId, comment.id, note?.id ? Number(note.id) : null, contentHash, isInternal, 'JIRA');
        // Also a text-only note recovered after a crash: this run sent no files and the note lists none. NULL stays.
        if (missing.length && (textOnly || (!files.length && Array.isArray(note?.attachments) && !note.attachments.length))) {
          textFirst.add(String(comment.id));
          queue.push(comment);
          pass?.item('delivered text first, images follow', detailOf(() => ({ msg: `Jira comment ${comment.id}: copied to Freshworks note ${note?.id} as text; ${missing.length} image(s) follow one by one`, data: { textOnly } })));
          continue;
        }
        const pendingRow = db.getSyncedComment(syncLinkId, comment.id);
        if (pendingRow && attachments.length) db.setSyncedCommentInlineMediaComplete(pendingRow.id, false);
        remember(note, missing);
      }
      const row = db.getSyncedComment(syncLinkId, comment.id);
      if (row && attachments.length) db.setSyncedCommentInlineMediaComplete(row.id, syncedRow ? null : false);
      // A recovered response with unknown visibility must not authorize sharing attachment URLs.
      if (attachments.length && note.private !== targetPrivate) destinations.clear();
      const editedBody = renderFreshNoteBodyWithMedia(comment, header, marker, integration, mediaAttachments, destinations, freshClient);
      if (syncedRow || editedBody !== noteBody) {
        try { await freshClient.updateNote(Number(note.id), editedBody); }
        catch (error: any) {
          if (error?.response?.status !== 404) throw error;
          skipDeletedNote(row?.id, note.id);
          continue;
        }
      }
      if (row) {
        db.updateSyncedCommentHash(row.id, contentHash);
        if (attachments.length) db.setSyncedCommentInlineMediaComplete(row.id, true);
      }
      completeEffect(db, 'COMMENT_JIRA_TO_FRESH', integration.id, syncLinkId, comment.id);
      db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey, freshId: freshTicketId,
        action: 'SYNC_COMMENTS', status: 'SUCCESS', triggerSource,
        message: `Synced Jira comment ${comment.id} to Freshworks #${freshTicketId} (${attachments.length} attachments)` });
      const outcome = placeholdersKept.length ? 'images placeholder kept' : !syncedRow ? 'copied'
        : textFirst.has(String(comment.id)) ? 'images delivered after text' : unchanged ? 'images completed' : 'edit propagated';
      pass?.item(outcome, detailOf(() => ({ msg: `Jira comment ${comment.id}: ${placeholdersKept.length
        ? `${placeholdersKept.join('; ')}; text placeholder kept (SKIPPED logged)` : outcome} (Freshworks note ${note?.id})`,
        data: { noteId: note?.id, internal: isInternal, visibilityBasis: jiraCommentVisibility(comment, integration).basis, images: attachments.length,
          ...(placeholdersKept.length ? { placeholdersKept: placeholdersKept.length } : {}),
          ...(syncedRow && !textFirst.has(String(comment.id)) ? { previousHash: syncedRow.contentHash, hash: contentHash } : {}) } })));

    } catch (error) {
      itemFailure(db, failures, error, 'SYNC_COMMENTS', syncLinkId, comment.id);
      pass?.item('failed', detailOf(() => ({ msg: `Jira comment ${comment.id}: delivery failed: ${(error as Error)?.message}` })));
    }
  }
  await markDeletedComments({ db, integration, syncLinkId, source: 'JIRA', listed: comments, jiraKey, freshTicketId, triggerSource, failures, pass,
    findDeleted: async ids => {
      // Jira answers 404 for a comment the account may not see, too; only the history of the issue tells a deletion. One that
      // was settled before counts no more, and with fewer deletions than comments left nobody knows which one is hidden.
      const deletions = await unsettledJiraDeletions(db, jiraClient, jiraKey, syncLinkId);
      if (deletions <= 0) return { deleted: [], unclear: ids };
      const gone: string[] = [];
      for (const id of ids) if (await jiraClient.getComment(jiraKey, id) === null) gone.push(id);
      return gone.length <= deletions ? { deleted: gone, unclear: [] } : { deleted: [], unclear: gone };
    },
    copyText: async id => { const note = (await freshClient.getConversations(freshTicketId)).find(item => String(item.id) === id); return note && String(note.body || note.body_text || ''); },
    copyDeleted: async id => !(await freshClient.getConversations(freshTicketId)).some(item => String(item.id) === id),
    replace: (id, marker) => freshClient.updateNote(Number(id), `${DELETED_COMMENT_TEXT}${marker === null ? '' : `<br/><br/>${escapeHtml(marker)}`}`)
  });
  pass?.end({ serviceAccountId: jiraConfig?.serviceAccountId ? 'configured' : 'not configured' },
    jiraConfig?.serviceAccountId ? undefined : 'no service account id is configured: own copies are recognised only by their markers (the usual cause of a copy-back)');
  throwSideEffectFailures(failures);
}

export async function syncFreshConversationsToJira(
  db: AppDatabase,
  inlineImageService: InlineImageService,
  freshTicketId: number,
  jiraKey: string,
  syncLinkId: string,
  jiraClient: JiraClient,
  freshClient: FreshClient,
  integration: IntegrationRule,
  triggerSource: SyncLog['triggerSource'] = 'POLLING',
  listConversations = () => freshClient.getConversations(freshTicketId)
): Promise<void> {
  const conversations = await listConversations();
  const freshConfig = integration.freshConnectionId ? db.getFreshConnectionConfig(integration.freshConnectionId) : null;
  const failures: unknown[] = [];
  const pass = tracePass('Comments (Freshworks → Jira)');
  for (const conv of conversations) {
    try {
      // As in the other direction, the synced-row check follows the bot and pairing filters.
      const syncedRow = db.getSyncedComment(syncLinkId, undefined, conv.id);
      if (syncedRow) completeEffect(db, 'COMMENT_FRESH_TO_JIRA', integration.id, syncLinkId, conv.id);
      const skip = freshConversationSkipReason(conv, freshConfig?.serviceAgentId, integration);
      if (skip !== null) {
        pass?.item(`skipped (${skip})`, detailOf(() => ({ msg: `Freshworks conversation ${conv.id} not copied: ${freshSkipExplanation(skip, conv)}`, data: { reason: skip } })));
        continue;
      }

      const bodyText = freshNoteText(conv);
      const isPrivate = isFreshConversationPrivate(conv);

      const marker = InlineImageService.createCommentMarker('FRESH', integration.id, syncLinkId, conv.id);
      const newHash = freshNoteHash(conv);

      if (syncedRow) {
        // Edits only: the hash basis is the plain text stored at creation. Visibility changes are not propagated; a deleted
        // note is handled after this loop (markDeletedComments).
        if (newHash === syncedRow.contentHash) { pass?.item('already copied'); continue; }
        // Seen without a copy (a manual link's existing note, or a delivery whose Jira id was not returned): nothing to edit.
        if (!syncedRow.jiraCommentId) {
          db.updateSyncedCommentHash(syncedRow.id, newHash);
          pass?.item('seen without a copy', detailOf(() => ({ msg: `Freshworks conversation ${conv.id}: seen without a copy (a manual link's existing note, or no Jira id returned); hash recorded, nothing to edit` })));
          continue;
        }
        // A copy created public (or of unknown visibility) must not receive text from a source that is now internal.
        if (isPrivate && syncedRow.targetPrivate !== true) {
          db.updateSyncedCommentHash(syncedRow.id, newHash);
          db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey, freshId: freshTicketId,
            action: 'SYNC_COMMENTS', status: 'SKIPPED', triggerSource,
            message: `Freshworks note ${conv.id}: visibility tightened (or unknown for older rows); edit not propagated to a possibly public copy` });
          pass?.item('visibility tightened', detailOf(() => ({ msg: `Freshworks conversation ${conv.id}: private now, but its Jira copy ${syncedRow.targetPrivate === false ? 'is public' : 'has unknown visibility'}; edit not propagated` })));
          continue;
        }
        const updated = await renderJiraCommentBody(db, inlineImageService, conv, bodyText, marker, jiraKey, freshTicketId, syncLinkId, jiraClient, freshClient, integration, triggerSource);
        try {
          await jiraClient.updateComment(jiraKey, syncedRow.jiraCommentId, updated);
        } catch (err: any) {
          if (err?.response?.status !== 404) throw err;
          db.updateSyncedCommentHash(syncedRow.id, newHash);
          db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey, freshId: freshTicketId,
            action: 'SYNC_COMMENTS', status: 'SKIPPED', triggerSource,
            message: `Jira comment ${syncedRow.jiraCommentId} for Freshworks note ${conv.id} no longer exists; edit not propagated` });
          // The hash is recorded, so this is written once per deletion: a no-op explains it.
          pass?.item('target comment deleted', detailOf(() => ({ level: 'INFO', msg: `Freshworks conversation ${conv.id}: Jira comment ${syncedRow.jiraCommentId} no longer exists; not recreated, edit not propagated` })));
          continue;
        }
        db.updateSyncedCommentHash(syncedRow.id, newHash);
        db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey, freshId: freshTicketId,
          action: 'SYNC_COMMENTS', status: 'SUCCESS', triggerSource,
          message: `Updated Jira comment ${syncedRow.jiraCommentId} after source edit of Freshworks note ${conv.id}` });
        pass?.item('edit propagated', detailOf(() => ({ msg: `Freshworks conversation ${conv.id}: edit propagated to Jira comment ${syncedRow.jiraCommentId}`,
          data: { previousHash: syncedRow.contentHash, hash: newHash, private: isPrivate } })));
        continue;
      }

      const formattedComment = await renderJiraCommentBody(db, inlineImageService, conv, bodyText, marker, jiraKey, freshTicketId, syncLinkId, jiraClient, freshClient, integration, triggerSource);

      const createdComment = await deliverSideEffect({ db,
        identity: effectIdentity('COMMENT_FRESH_TO_JIRA', integration.id, syncLinkId, conv.id, marker),
        find: async () => (await jiraClient.getComments(jiraKey)).filter(item => adfToText(item.body).includes(marker)),
        prepare: async () => { requireMarkerlessTargetBot(db, integration, 'JIRA'); },
        create: () => jiraClient.addComment(jiraKey, formattedComment, isPrivate)
      });
      db.recordSyncedComment(syncLinkId, createdComment?.id || null, conv.id, newHash, isPrivate, 'FRESH');
      db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey, freshId: freshTicketId,
        action: 'SYNC_COMMENTS', status: 'SUCCESS', triggerSource,
        message: `Synced Freshworks conversation ${conv.id} to Jira ${jiraKey}` });
      completeEffect(db, 'COMMENT_FRESH_TO_JIRA', integration.id, syncLinkId, conv.id);
      pass?.item('copied', detailOf(() => ({ msg: `Freshworks conversation ${conv.id}: copied to Jira comment ${createdComment?.id ?? '(id not returned)'}`, data: { private: isPrivate } })));
    } catch (error) {
      itemFailure(db, failures, error, 'SYNC_COMMENTS', syncLinkId, conv.id);
      pass?.item('failed', detailOf(() => ({ msg: `Freshworks conversation ${conv.id}: delivery failed: ${(error as Error)?.message}` })));
    }
  }
  await markDeletedComments({ db, integration, syncLinkId, source: 'FRESH', listed: conversations, jiraKey, freshTicketId, triggerSource, failures, pass,
    findDeleted: async ids => {
      // Freshworks has no read of one conversation. The list is read again: a note deleted while its pages were read moves
      // another one across a page boundary, out of the first list.
      const again = new Set((await freshClient.getConversations(freshTicketId)).map(item => String(item.id)));
      return { deleted: ids.filter(id => !again.has(id)), unclear: [] };
    },
    copyText: async id => { const comment = await jiraClient.getComment(jiraKey, id); return comment ? adfToText(comment.body) : undefined; },
    copyDeleted: async () => await unsettledJiraDeletions(db, jiraClient, jiraKey, syncLinkId) > 0,
    replace: (id, marker) => jiraClient.updateComment(jiraKey, id, textToAdf(marker === null ? DELETED_COMMENT_TEXT : `${DELETED_COMMENT_TEXT}\n\n${marker}`))
  });
  pass?.end({ serviceAgentId: freshConfig?.serviceAgentId ? 'configured' : 'not configured' },
    freshConfig?.serviceAgentId ? undefined : 'no service agent id is configured: own copies are recognised only by their markers (the usual cause of a copy-back)');
  throwSideEffectFailures(failures);
}

/**
 * How many comments were deleted from the Jira issue that the ledger of the pair has not settled. Only since about the time
 * its first comment was recorded: an older deletion is none of a recorded comment, and would stand for one that is only hidden.
 */
async function unsettledJiraDeletions(db: AppDatabase, jiraClient: JiraClient, jiraKey: string, syncLinkId: string): Promise<number> {
  return await jiraClient.countDeletedComments(jiraKey, db.commentLedgerStart(syncLinkId) ?? new Date(0)) - db.countForgottenComments(syncLinkId, 'JIRA');
}

/**
 * With `onCommentDelete: MARK_DELETED`, replaces the text of each copy whose original was deleted (Project Pitfalls §56).
 * `listed` is every comment of the source record; `findDeleted` takes a second look at the ones that are missing from it.
 * Only a copy is written, never an original: the ledger names the side a comment was written on, and a row from before it
 * did needs our marker of that original in the copy. The copy keeps its visibility and its files, and is written once: the
 * row then forgets the original.
 */
async function markDeletedComments(options: {
  db: AppDatabase; integration: IntegrationRule; syncLinkId: string; source: CommentSource; listed: Array<{ id?: unknown }>;
  jiraKey: string; freshTicketId: number; triggerSource: SyncLog['triggerSource']; failures: unknown[]; pass: TracePass | undefined;
  /** Of the missing comments, the ones that were deleted, and the ones that may only be hidden from the account. */
  findDeleted: (sourceIds: string[]) => Promise<{ deleted: string[]; unclear: string[] }>;
  /** The text of a copy; undefined when it was not found. */
  copyText: (copyId: string) => Promise<string | undefined>;
  /** Whether a copy that was not found was deleted; false when it may only be hidden from the account. */
  copyDeleted: (copyId: string) => Promise<boolean>;
  /** `marker` is null on a rule without technical signatures. */
  replace: (copyId: string, marker: string | null) => Promise<unknown>;
}): Promise<void> {
  const { db, integration, syncLinkId, source, pass, failures } = options;
  if (integration.onCommentDelete !== 'MARK_DELETED') return;
  const listed = new Set(options.listed.map(item => String(item.id)));
  // Like an edit: not while the rule leaves comments of this visibility alone.
  const missing = db.listCommentCopies(syncLinkId, source).filter(row => !listed.has(row.sourceId) &&
    (row.targetPrivate === null || commentVisibilityBlock(row.targetPrivate, integration) === null));
  if (!missing.length) return;
  const log = (status: 'SUCCESS' | 'SKIPPED', message: string) => db.addLog({ id: crypto.randomUUID(), integrationId: integration.id,
    jiraKey: options.jiraKey, freshId: options.freshTicketId, action: 'SYNC_COMMENTS', status, triggerSource: options.triggerSource, message });
  let found: Awaited<ReturnType<typeof options.findDeleted>>;
  try { found = await options.findDeleted(missing.map(row => row.sourceId)); }
  catch (error) { return itemFailure(db, failures, error, 'SYNC_COMMENTS', syncLinkId, missing[0].sourceId); }
  for (const row of missing) {
    const [original, copy] = source === 'JIRA' ? [`Jira comment ${row.sourceId}`, `Freshworks note ${row.copyId}`] : [`Freshworks note ${row.sourceId}`, `Jira comment ${row.copyId}`];
    if (found.unclear.includes(row.sourceId)) {
      const message = `${original} is no longer visible to the sync account, but its deletion is not certain; its copy, ${copy}, is left as it is`;
      if (row.known && !db.hasLogMessage(integration.id, options.jiraKey, message)) log('SKIPPED', message);
      pass?.item('hidden or deleted, copy left', detailOf(() => ({ msg: message })));
      continue;
    }
    if (!found.deleted.includes(row.sourceId)) { pass?.item('missing from the list, but it exists'); continue; }
    try {
      let copyGone = false;
      if (!row.known) {
        const text = await options.copyText(row.copyId);
        copyGone = text === undefined;
        if (text !== undefined && !text.includes(InlineImageService.createCommentMarker(source, integration.id, syncLinkId, row.sourceId))) {
          // The copy was deleted and this is the original, or nothing tells. Never written, and not looked at again from either
          // side: naming the other side would be a guess that later overwrites an original.
          db.markCommentSourceUnknown(row.id);
          pass?.item('deleted, but not known as the original', detailOf(() => ({ msg: `${original} was deleted; nothing shows that ${copy} is its copy, so it is left as it is` })));
          continue;
        }
      }
      if (!copyGone) {
        try {
          // Not the marker of a copy: a comment that becomes visible again is delivered anew, not taken for this text.
          await options.replace(row.copyId, integration.technicalSignaturesEnabled === false ? null
            : InlineImageService.createSideEffectMarker('COMMENT_DELETED', integration.id, syncLinkId, row.sourceId));
        } catch (error: any) {
          if (error?.response?.status !== 404) throw error;
          copyGone = true;
        }
      }
      if (copyGone && !await options.copyDeleted(row.copyId)) {
        // Settled now, it would keep the text of the deleted comment for good.
        const message = `${original} was deleted, but its copy, ${copy}, is not visible to the sync account; the next pass tries again`;
        // Not for a row of unknown origin: the hidden comment could be the original.
        if (row.known && !db.hasLogMessage(integration.id, options.jiraKey, message)) log('SKIPPED', message);
        pass?.item('deleted, copy hidden', detailOf(() => ({ msg: message })));
        continue;
      }
      db.forgetDeletedComment(syncLinkId, row, source);
      if (!copyGone) log('SUCCESS', `${original} was deleted; its copy, ${copy}, now says so`);
      pass?.item(copyGone ? 'deleted on both sides' : 'deleted, copy marked', detailOf(() => ({ msg: `${original} was deleted; ${copy} ${copyGone ? 'no longer exists either' : `now says "${DELETED_COMMENT_TEXT}"`}` })));
    } catch (error) {
      itemFailure(db, failures, error, 'SYNC_COMMENTS', syncLinkId, row.sourceId);
      pass?.item('failed', detailOf(() => ({ msg: `${original} was deleted, but ${copy} could not be marked: ${(error as Error)?.message}` })));
    }
  }
}

/** Why a pass leaves a comment alone; the pass names it in its trace and the predicates below are `=== null` of it. */
type CommentSkipReason = 'bot author' | 'pairing or effect marker' | CommentVisibilityBlock;

/**
 * Why the Jira -> Freshworks pass does not copy this comment, or null when it does: written by the service account,
 * with a pairing or bridged-item marker (they survive polling even without bot IDs), or of a visibility the rule does
 * not sync. Writes no trace line: rule preview shares it.
 */
function jiraCommentSkipReason(comment: any, serviceAccountId: string | undefined, integration: IntegrationRule): CommentSkipReason | null {
  if (serviceAccountId && comment.author?.accountId === serviceAccountId) return 'bot author';
  if (InlineImageService.isPairingComment(adfToText(comment.body))) return 'pairing or effect marker';
  return commentVisibilityBlock(isJiraCommentInternal(comment, integration), integration);
}

/** Whether the Jira -> Freshworks pass copies this comment. */
function copiesJiraComment(comment: any, serviceAccountId: string | undefined, integration: IntegrationRule): boolean {
  return jiraCommentSkipReason(comment, serviceAccountId, integration) === null;
}

/**
 * Why the Freshworks -> Jira pass does not copy this conversation, or null when it does: written by the service agent,
 * with a pairing comment or anti-loop token, or of a visibility the rule does not sync. Writes no trace line.
 */
function freshConversationSkipReason(conv: any, serviceAgentId: number | undefined, integration: IntegrationRule): CommentSkipReason | null {
  if (serviceAgentId && Number(conv.user_id) === Number(serviceAgentId)) return 'bot author';
  if (InlineImageService.isPairingComment(freshNoteText(conv)) || InlineImageService.isPairingComment(conv.body || conv.body_text || '')) return 'pairing or effect marker';
  return commentVisibilityBlock(isFreshConversationPrivate(conv), integration);
}

/** Whether the Freshworks -> Jira pass copies this conversation. */
function copiesFreshConversation(conv: any, serviceAgentId: number | undefined, integration: IntegrationRule): boolean {
  return freshConversationSkipReason(conv, serviceAgentId, integration) === null;
}

/** Trace-only: the skip reason with the facts behind it (account id, visibility basis, setting). Call inside {@link detailOf}. */
function jiraSkipExplanation(reason: CommentSkipReason, comment: any, integration: IntegrationRule): string {
  if (reason === 'bot author') return `${reason} (author accountId ${comment.author?.accountId} = service account)`;
  if (reason === 'pairing or effect marker') return `${reason} (the text carries a Sync Hub marker: a copy made by the sync)`;
  const { internal, basis } = jiraCommentVisibility(comment, integration);
  return `${reason} (${internal ? 'internal' : 'public'} comment: ${basis}; ${internal ? 'syncInternalNotes' : 'syncComments'} is off)`;
}

/** Trace-only: the skip reason of a Freshworks conversation with the facts behind it. Call inside {@link detailOf}. */
function freshSkipExplanation(reason: CommentSkipReason, conv: any): string {
  if (reason === 'bot author') return `${reason} (user_id ${conv.user_id} = service agent)`;
  if (reason === 'pairing or effect marker') return `${reason} (the text carries a Sync Hub marker: a copy made by the sync)`;
  return `${reason} (${isFreshConversationPrivate(conv) ? 'private note; syncInternalNotes' : 'public conversation; syncComments'} is off)`;
}

/** The detail of one trace line for {@link TracePass.item}; a throw while building it leaves the item counted without a line. */
function detailOf(build: () => NonNullable<Parameters<TracePass['item']>[1]>): NonNullable<Parameters<TracePass['item']>[1]> | undefined {
  try { return build(); } catch { return undefined; }
}

/** Header templates used when the rule sets none; they reproduce the headers written before JFSHD-110. */
const DEFAULT_COMMENT_HEADERS = { JIRA_TO_FRESH: '[Jira | {{author}}]:', FRESH_TO_JIRA: '[Freshworks | {{author}}]:' } as const;

/** `YYYY-MM-DD HH:mm UTC` of a provider timestamp; empty when it is missing or cannot be parsed. */
function headerTimestamp(value: unknown): string {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isNaN(time) ? '' : `${new Date(time).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/**
 * Header line of a comment copy (JFSHD-110): the rule's template for the direction (absent: the default) rendered with
 * the source comment's author and creation time and the pair's ids, trimmed. Null when the rule writes no header (or it
 * renders empty). Plain text, escaped by the caller; never part of a comment hash.
 */
function renderCommentHeader(
  integration: IntegrationRule, direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA',
  values: { author: string; created: unknown; jiraKey?: string; freshId?: number }
): string | null {
  return renderCommentHeaderWithSource(integration, direction, values).header;
}

/** {@link renderCommentHeader} with where the template came from, for the passes' trace lines (rule preview stays untraced). */
function renderCommentHeaderWithSource(
  integration: IntegrationRule, direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA',
  values: { author: string; created: unknown; jiraKey?: string; freshId?: number }
): { header: string | null; source: 'rule template' | 'default template' | 'none (commentHeaderTemplates is false)' } {
  const configured = direction === 'JIRA_TO_FRESH' ? integration.commentHeaderTemplates?.freshNote : integration.commentHeaderTemplates?.jiraComment;
  if (configured === false) return { header: null, source: 'none (commentHeaderTemplates is false)' };
  const header = renderTemplate(configured ?? DEFAULT_COMMENT_HEADERS[direction],
    { author: values.author, timestamp: headerTimestamp(values.created), jiraKey: values.jiraKey, freshId: values.freshId }).trim();
  return { header: header || null, source: configured === undefined ? 'default template' : 'rule template' };
}

/**
 * Header the comment pass would write on the copy of the record's newest comment it copies, for the rule preview
 * (JFSHD-110). Undefined when the record has no such comment, null when the rule writes no header. Read-only; the
 * comments are filtered by the same predicates as the pass. An id not known yet (a record still to be created) leaves
 * its placeholder verbatim.
 */
export async function newestCommentHeader(
  db: AppDatabase, integration: IntegrationRule, direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA',
  ids: { jiraKey?: string; freshTicketId?: number }, jiraClient: JiraClient, freshClient: FreshClient
): Promise<string | null | undefined> {
  if (direction === 'JIRA_TO_FRESH') {
    const serviceAccountId = integration.jiraConnectionId ? db.getJiraConnectionConfig(integration.jiraConnectionId)?.serviceAccountId : undefined;
    const comment = (await jiraClient.getComments(ids.jiraKey!)).filter(item => copiesJiraComment(item, serviceAccountId, integration)).at(-1);
    return comment && renderCommentHeader(integration, direction,
      { author: comment.author?.displayName || 'Jira User', created: comment.created, jiraKey: ids.jiraKey, freshId: ids.freshTicketId });
  }
  const serviceAgentId = integration.freshConnectionId ? db.getFreshConnectionConfig(integration.freshConnectionId)?.serviceAgentId : undefined;
  const conv = (await freshClient.getConversations(ids.freshTicketId!)).filter(item => copiesFreshConversation(item, serviceAgentId, integration)).at(-1);
  return conv && renderCommentHeader(integration, direction,
    { author: await freshNoteAuthor(conv, freshClient), created: conv.created_at, jiraKey: ids.jiraKey, freshId: ids.freshTicketId });
}

/** Whether a Jira comment becomes a private Freshworks note. A restriction or explicit flag always wins; unflagged comments follow the rule. */
export function isJiraCommentInternal(comment: any, integration: IntegrationRule): boolean {
  return jiraCommentVisibility(comment, integration).internal;
}

/**
 * Replaces `[Image: label]` placeholders of images attached to the note itself with `<img>` tags
 * pointing at the attachment page URL. A label is a Jira filename (alt) or a media id resolved through
 * `filenames`. Unmatched or ambiguous labels keep the placeholder. Returns null when nothing changed.
 */
export function embedFreshInlineImages(
  body: string, attachments: any[] | undefined, filenames: Map<string, string>,
  freshClient: Pick<FreshClient, 'getAttachmentPageUrl'>
): string | null {
  if (!Array.isArray(attachments) || !attachments.length) return null;
  let changed = false;
  const result = body.replace(/<em>\[Image: ([^<\]]*)\]<\/em>/g, (whole, escaped: string) => {
    const label = unescapeHtml(escaped);
    const filename = filenames.get(label) ?? label;
    const matches = attachments.filter(att => comparableFilename(String(att?.name ?? att?.file_name ?? '')) === comparableFilename(filename));
    const url = matches.length === 1 ? freshClient.getAttachmentPageUrl?.(Number(matches[0].id)) : null;
    if (!url) return whole;
    changed = true;
    return `<img src="${escapeHtml(url)}" alt="${escapeHtml(filename)}">`;
  });
  return changed ? result : null;
}

/** Account for Freshworks' note serialization while preserving edits to content and attributes. */
function equivalentFreshNoteBodies(actual: unknown, expected: string): boolean {
  const normalize = (body: string): string => {
    let result = body.trim();
    // Only strip a balanced single outer div, never a pair of adjacent divs.
    while (/^<div>/i.test(result) && /<\/div>$/i.test(result)) {
      const tags = [...result.matchAll(/<\/?div\b[^>]*>/gi)];
      let depth = 0;
      let wraps = true;
      for (let i = 0; i < tags.length; i++) {
        depth += /^<\//.test(tags[i][0]) ? -1 : 1;
        if (depth === 0 && i < tags.length - 1) { wraps = false; break; }
      }
      if (!wraps || depth !== 0) break;
      result = result.replace(/^<div>/i, '').replace(/<\/div>$/i, '').trim();
    }
    return result
      .replace(/<\/?(?:p|div)>/gi, tag => tag.startsWith('</') ? '</div>' : '<div>')
      .replace(/<br\s*\/?>/gi, '<br>')
      // Both products store quotes decoded and add this rel to links (verified live 2026-12-17).
      .replace(/&quot;/g, '"').replace(/&#0*39;/g, "'").replace(/ rel="noreferrer"/g, '')
      .replace(/<\/div>\r?\n(?=<(?:div|br)>)/g, '</div>');
  };
  return typeof actual === 'string' && normalize(actual) === normalize(expected);
}

/** Render only provider-native ADF media nodes; user-written placeholder text stays text. */
function renderFreshNoteBodyWithMedia(
  comment: any, header: string | null, marker: string, integration: IntegrationRule,
  mediaAttachments: Map<any, any>, destinations: Map<string, any>, freshClient: FreshClient
): string {
  const replacements = new Map<string, string>();
  const transform = (node: any): any => {
    if (!node || typeof node !== 'object') return node;
    if (node.type === 'media') {
      const attachment = mediaAttachments.get(node.attrs);
      const destination = attachment && destinations.get(String(attachment.id));
      const url = destination && freshClient.getAttachmentPageUrl(Number(destination.id));
      if (url) {
        const token = crypto.randomUUID();
        replacements.set(`<em>[Image: ${token}]</em>`, `<img src="${escapeHtml(url)}" alt="${escapeHtml(attachment.filename)}">`);
        return { ...node, attrs: { ...node.attrs, alt: token } };
      }
    }
    return { ...node, ...(Array.isArray(node.content) ? { content: node.content.map(transform) } : {}) };
  };
  let body = renderFreshNoteBody({ ...comment, body: transform(comment.body) }, header, marker, integration);
  for (const [token, image] of replacements) body = body.replace(token, image);
  return body;
}

/** Freshworks note HTML for a Jira comment; shared by creation and edit propagation. The whole header is escaped, so neither template nor values add markup. */
function renderFreshNoteBody(comment: any, header: string | null, marker: string, integration: IntegrationRule): string {
  return `${header === null ? '' : `<strong>${escapeHtml(header)}</strong><br/>`}${adfToHtml(comment.body)}${integration.technicalSignaturesEnabled === false ? '' : `<br/><br/>${marker}`}`;
}

/**
 * ADF comment body for a Freshworks note; shared by creation and edit propagation.
 * Private notes become internal Jira comments and carry their inline images like public ones:
 * Jira Service Management shows issue attachments on the portal only when they belong to a public comment.
 */
async function renderJiraCommentBody(
  db: AppDatabase, inlineImageService: InlineImageService, conv: any, bodyText: string, marker: string,
  jiraKey: string, freshTicketId: number, syncLinkId: string, jiraClient: JiraClient, freshClient: FreshClient, integration: IntegrationRule,
  triggerSource: SyncLog['triggerSource']
): Promise<any> {
  const rawBody = conv.body || conv.body_text || '';
  const hasHtml = Boolean(conv.body);
  let processedHtml = (conv.body || '').replace(/<img\b[^>]*>/gi, '[Image omitted]');
  const plainFallback = bodyText.replace(/<img\b[^>]*>/gi, '[Image omitted]');
  let mediaIds = new Map<string, string>();
  const hasImages = /<img\b/i.test(rawBody);
  const inlineImagesOn = integration.syncInlineImages !== false;
  if (inlineImagesOn && hasImages) {
    try {
      const imgResult = await inlineImageService.processFreshHtmlImagesForJira(
        rawBody, jiraKey, jiraClient, freshClient, inlineImageRegistry(db, syncLinkId, integration.id, { freshId: freshTicketId, triggerSource }), conv.attachments, { omitRejected: true }
      );
      processedHtml = imgResult.transformedHtml;
      // Resolved before the comment is created, so a transient failure here is retried without a side effect.
      mediaIds = await resolveInlineMediaIds(imgResult.media, jiraClient);
    } catch (imgErr: any) {
      console.warn(`[SyncEngine] Error processing conversation inline images for ${jiraKey}:`, imgErr.message);
      currentTrace()?.warn(`[SyncEngine] Error processing conversation inline images for ${jiraKey}: ${imgErr.message}`);
      throw imgErr;
    }
  }
  const author = await freshNoteAuthorWithSource(conv, freshClient);
  const { header, source: headerSource } = renderCommentHeaderWithSource(integration, 'FRESH_TO_JIRA',
    { author: author.name, created: conv.created_at, jiraKey, freshId: freshTicketId });
  traceDetail(trace => {
    trace.debug(`Freshworks conversation ${conv.id}: header from ${headerSource}`, { header, source: headerSource, author: author.source() });
    if (!inlineImagesOn && hasImages) trace.debug(`Freshworks conversation ${conv.id}: inline images not embedded: syncInlineImages is off`);
  });
  const bodyAdf = hasHtml ? embedInlineMedia(htmlToAdf(processedHtml), mediaIds) : textToAdf(plainFallback);
  return {
    type: 'doc',
    version: 1,
    content: [
      ...(header === null ? [] : [{ type: 'paragraph', content: [{ type: 'text', text: header, marks: [{ type: 'strong' }] }] }]),
      ...(bodyAdf.content || []),
      ...(integration.technicalSignaturesEnabled === false ? [] : [{ type: 'paragraph', content: [{ type: 'text', text: marker }] }])
    ]
  };
}

/** Author shown in the header of a Freshworks note's Jira copy. See {@link freshNoteAuthorWithSource}. */
async function freshNoteAuthor(conv: any, freshClient: FreshClient): Promise<string> {
  return (await freshNoteAuthorWithSource(conv, freshClient)).name;
}

/**
 * Author shown in the header of a Freshworks conversation's Jira copy, and (for a debug trace, Project Pitfalls §48)
 * where it came from. An incoming conversation (a requester's email or reply) names its author in from_email. An
 * agent's conversation (`incoming: false`) does not: Freshdesk fills from_email with the helpdesk mailbox
 * (`support <support@…>`) and private notes leave it empty, so the user_id is resolved first and from_email is only the
 * fallback. A conversation without `incoming` keeps from_email first. The name is cosmetic: a failed lookup never fails
 * delivery and ends in `Freshworks User`.
 */
async function freshNoteAuthorWithSource(conv: any, freshClient: FreshClient): Promise<{ name: string; source: () => string }> {
  const fromEmail = String(conv.from_email || '');
  if (fromEmail && conv.incoming !== false) return { name: fromEmail, source: () => 'from_email' };
  let name = '';
  let failed = false;
  if (conv.user_id != null) {
    try { name = (await freshClient.getUserDisplayName(Number(conv.user_id))) || ''; }
    catch (err: any) {
      failed = true;
      console.warn(`[SyncEngine] Could not resolve Freshworks user ${conv.user_id}:`, err?.message);
      currentTrace()?.warn(`[SyncEngine] Could not resolve Freshworks user ${conv.user_id}: ${err?.message}`);
    }
  }
  if (name) return { name, source: () => `user ${conv.user_id}` };
  // Why the user_id named nobody; built only when a trace asks.
  const why = () => conv.user_id == null ? 'no user_id'
    : failed ? `the lookup of user ${conv.user_id} failed`
      : freshClient.userLookupForbidden?.(Number(conv.user_id))
        ? `user ${conv.user_id} is not readable (HTTP 403): the connection's agent may not read agents or requesters`
        : `user ${conv.user_id} has no name`;
  if (fromEmail) return { name: fromEmail, source: () => `from_email (an agent's conversation; ${why()})` };
  return { name: 'Freshworks User', source: () => `fallback (${why()})` };
}
