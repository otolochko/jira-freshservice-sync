import { crc32 } from 'node:zlib';
import { DomUtils, Parser, parseDocument } from 'htmlparser2';
import FormData from 'form-data';

export const mediaChecks = [
  { name: 'jira_comment_attachment_to_fresh', side: 'jira', kind: 'attachment' },
  { name: 'fresh_comment_attachment_to_jira', side: 'fresh', kind: 'attachment' },
  { name: 'jira_comment_inline_to_fresh', side: 'jira', kind: 'inline' },
  { name: 'fresh_comment_inline_to_jira', side: 'fresh', kind: 'inline' },
  { name: 'fresh_private_inline_to_jira', side: 'fresh', kind: 'private' },
  { name: 'jira_description_inline_on_create', side: 'jira', kind: 'description' },
  { name: 'fresh_description_inline_on_create', side: 'fresh', kind: 'description' }
];

export function mediaStagingAllowed(rule, matchesTriggerFilters, { jiraLabel, freshTag }) {
  if (/\s/.test(jiraLabel) || rule.filterJiraJql) return false;
  const jira = rule.triggerFilters?.jiraFilters;
  const fresh = rule.triggerFilters?.freshFilters;
  return [[jira, labels => ({ fields: { labels } }), jiraLabel], [fresh, tags => ({ tags }), freshTag]]
    .every(([scope, record, gate]) => scope && !Array.isArray(scope)
      && !scope.all?.length && !scope.synced?.length
      && !matchesTriggerFilters(record([]), scope.newItems)
      && matchesTriggerFilters(record([gate]), scope.newItems));
}

/** Same pixels for all images, with unique PNG metadata so byte matching identifies the case. */
export function mediaFixtureBytes(png, marker) {
  const data = Buffer.from(`tEXtTest\0${marker}`);
  const chunk = Buffer.alloc(data.length + 8);
  chunk.writeUInt32BE(data.length - 4);
  data.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(data), chunk.length - 4);
  return Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]);
}

function adfMediaIds(node, parents = []) {
  if (node?.type === 'media' && parents.includes('mediaSingle')) return [String(node.attrs?.id ?? '')];
  return (node?.content || []).flatMap(child => adfMediaIds(child, [...parents, node.type]));
}

function adfHasFile(node, id, container) {
  return (node?.type === container && node.content?.some(child => child.type === 'media' && child.attrs?.id === id))
    || (node?.content || []).some(child => adfHasFile(child, id, container));
}

function freshUrl(file) {
  return file.attachment_url || file.content_url || file.url;
}

const withoutQuery = url => String(url).split(/[?#]/)[0];

function imgReferencesFile(attrs, file, fresh) {
  const urls = [freshUrl(file), fresh.getAttachmentPageUrl(Number(file.id))].filter(Boolean);
  // Freshdesk may re-sign attachment URLs or serve the portal page path with a suffix, so also compare without the query.
  const bare = urls.map(withoutQuery);
  const portalPath = new RegExp(`/helpdesk/attachments/${String(file.id)}(?:[/?#]|$)`);
  return Boolean(attrs.src) &&
    (attrs['data-id'] === String(file.id) || urls.includes(attrs.src) || bare.includes(withoutQuery(attrs.src)) || portalPath.test(attrs.src));
}

function freshReferencesFile(html, file, fresh) {
  let found = false;
  const parser = new Parser({ onopentag(name, attrs) {
    if (name === 'img' && imgReferencesFile(attrs, file, fresh)) found = true;
  } });
  parser.end(html || '');
  return found;
}

const escapeHtml = value => String(value).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function freshImage(marker, att, fresh) {
  return `<p>${marker}</p><p><img src="${escapeHtml(fresh.getAttachmentPageUrl(Number(att.id)))}" data-id="${escapeHtml(att.id)}" alt="${escapeHtml(att.name)}"></p>`;
}

function jiraMediaDoc(textToAdf, marker, id, filename, inline) {
  const doc = textToAdf(marker);
  const content = [{ type: 'media', attrs: { id, alt: filename, type: 'file', collection: '' } }];
  doc.content.push(inline
    ? { type: 'mediaSingle', attrs: { layout: 'center' }, content }
    : { type: 'mediaGroup', content });
  return doc;
}

export function classifyMedia({ inline, attachmentIds, placeholder }) {
  if (attachmentIds.length) return inline ? 'inline' : 'attachment_only';
  return placeholder ? 'placeholder_only' : 'missing';
}

function resultFields(snapshot) {
  return {
    commentIds: snapshot.comments.map(row => String(row.id)).sort(),
    attachmentIds: snapshot.files.map(row => String(row.id)).sort(),
    inline: snapshot.inline,
    placeholder: snapshot.placeholder
  };
}

export function mediaReplayStable(before, after) {
  const ids = entries => entries.map(String).sort().join(',');
  return ids(before.commentIds) === ids(after.commentIds)
    && ids(before.attachmentIds) === ids(after.attachmentIds)
    && before.inline === after.inline && before.placeholder === after.placeholder;
}

class MediaFixtureError extends Error {
  constructor(code, unsupported = false, status) {
    super(code);
    this.code = code;
    this.unsupported = unsupported;
    this.status = status;
  }
}

async function sourceFormat(operation) {
  try { return await operation(); }
  catch (error) {
    const status = error.response?.status;
    if ([400, 415, 422].includes(status)) throw new MediaFixtureError('MEDIA_SOURCE_FORMAT_REJECTED', true, status);
    throw error;
  }
}

/** Uses the same retained artifacts, queue entry point and provider clients as the standard live run. */
export function mediaScenarioRunner({ jira, fresh, freshPlatform, jiraAuthor, freshAuthor, ids, rule, requesterId,
  prefix, png, pair, mediaGates, manual, resyncPair, findLink, record, adfToText, textToAdf, checkAbort, save }) {
  async function snapshot(side, entity, marker, bytes, description) {
    checkAbort();
    let comments, candidates, body, inline, placeholder;
    if (side === 'jira') {
      const issue = await jira.getIssue(entity);
      comments = description ? [] : (await jira.getComments(entity)).filter(row => adfToText(row.body).includes(marker));
      body = description ? issue.fields.description : comments[0]?.body;
      candidates = issue.fields.attachment || [];
      const files = await findBytes(candidates, row => jira.downloadAttachment(row.content), bytes, marker);
      const mediaIds = adfMediaIds(body);
      inline = mediaIds.length > 0 && (await Promise.all(files.map(row => jira.getAttachmentMediaId(String(row.id))))).some(id => id && mediaIds.includes(id));
      placeholder = /\[Image:[^\]]+\]/.test(adfToText(body)) && mediaIds.length === 0;
      return { comments, files, inline, placeholder, text: adfToText(body) };
    }
    const ticket = await fresh.getTicket(entity);
    const rows = await fresh.getConversations(entity);
    comments = description ? [] : rows.filter(row => String(row.body || row.body_text || '').includes(marker));
    body = description ? ticket.description : comments[0]?.body;
    // Freshservice can surface the same attachment via both the ticket and its note.
    // The /api/v2/attachments/<id> endpoint exists on Freshservice only; Freshdesk rows always carry attachment_url.
    const downloadUrl = row => {
      const url = freshUrl(row) || (freshPlatform === 'freshdesk' ? '' : `/api/v2/attachments/${encodeURIComponent(row.id)}`);
      if (!url) throw new MediaFixtureError('MEDIA_ATTACHMENT_URL_MISSING');
      return url;
    };
    candidates = [...new Map([...(ticket.attachments || []), ...rows.flatMap(row => row.attachments || [])].map(row => [String(row.id), row])).values()];
    const files = await findBytes(candidates, row => fresh.downloadAttachment(downloadUrl(row)), bytes, marker);
    inline = files.some(row => freshReferencesFile(body, row, fresh));
    placeholder = /\[Image:[^\]]+\]/.test(body || '');
    return { comments, files, inline, placeholder, text: body || '' };
  }

  async function verifyLink(jiraKey, freshId, linkId) {
    const [byJira, byFresh] = await Promise.all([findLink({ jiraKey }), findLink({ freshTicketId: freshId })]);
    if (!byJira || byJira.id !== byFresh?.id || byJira.jiraIssueKey !== jiraKey || Number(byJira.freshTicketId) !== Number(freshId)
      || (linkId && byJira.id !== linkId)) throw new MediaFixtureError('MEDIA_LINK_MISMATCH');
    return byJira.id;
  }

  async function prepareComment(spec, marker, filename, bytes, detail) {
    const inline = spec.kind !== 'attachment';
    if (spec.side === 'jira') {
      detail.phase = 'jira_comment_upload';
      const [att] = await jiraAuthor.addAttachment(pair.jiraKey, filename, bytes);
      const id = await jiraAuthor.getAttachmentMediaId(String(att.id));
      if (!id) throw new MediaFixtureError('MEDIA_JIRA_UUID_UNAVAILABLE', true);
      detail.phase = 'jira_comment_create';
      const body = jiraMediaDoc(textToAdf, marker, id, filename, inline);
      const { data } = await sourceFormat(() => jiraAuthor.client.post(`/rest/api/3/issue/${encodeURIComponent(pair.jiraKey)}/comment`, {
        body, properties: [{ key: 'sd.public.comment', value: { internal: false } }]
      }));
      const row = (await jira.getComments(pair.jiraKey)).find(comment => String(comment.id) === String(data.id));
      if (!adfHasFile(row?.body, id, inline ? 'mediaSingle' : 'mediaGroup')) {
        throw new MediaFixtureError('MEDIA_SOURCE_SHAPE_MISSING', true);
      }
      return;
    }
    detail.phase = 'fresh_note_create';
    const note = await freshAuthor.addNote(pair.freshId, `<p>${marker}</p>`, spec.kind === 'private', [{ filename, buffer: bytes }]);
    if (!inline) return;
    const uploaded = note.attachments?.find(row => row.name === filename);
    if (!uploaded) throw new MediaFixtureError('MEDIA_SOURCE_ATTACHMENT_MISSING', true);
    detail.phase = 'fresh_note_embed';
    await sourceFormat(() => freshAuthor.updateNote(Number(note.id), freshImage(marker, uploaded, fresh)));
    const originals = await fresh.getConversations(pair.freshId);
    const row = originals.find(item => String(item.id) === String(note.id));
    if (!freshReferencesFile(row?.body, uploaded, fresh)) throw new MediaFixtureError('MEDIA_SOURCE_SHAPE_MISSING', true);
  }

  async function prepareDescription(spec, marker, filename, bytes, detail) {
    if (spec.side === 'jira') {
      detail.phase = 'jira_description_fixture';
      const issue = await jira.createIssue({ projectKey: rule.jiraProjectKey, issueType: rule.jiraIssueType,
        summary: marker, description: marker });
      record('jira', issue.key);
      detail.jiraKey = issue.key; save(detail);
      const [att] = await jira.addAttachment(issue.key, filename, bytes);
      const mediaId = await jira.getAttachmentMediaId(String(att.id));
      if (!mediaId) throw new MediaFixtureError('MEDIA_JIRA_UUID_UNAVAILABLE', true);
      await sourceFormat(() => jira.updateIssue(issue.key, { description: jiraMediaDoc(textToAdf, marker, mediaId, filename, true) }));
      if ((await findLink({ jiraKey: issue.key }))) throw new MediaFixtureError('MEDIA_FIXTURE_SYNC_RACE');
      const source = await snapshot('jira', issue.key, marker, bytes, true);
      if (!source.inline || !source.text.includes(marker)) throw new MediaFixtureError('MEDIA_SOURCE_SHAPE_MISSING', true);
      detail.sourceAttachmentIds = resultFields(source).attachmentIds; save(detail);
      await jira.updateIssue(issue.key, { labels: [mediaGates.jiraLabel] });
      detail.phase = 'jira_description_sync';
      await manual({ jiraKey: issue.key });
      const link = await findLink({ jiraKey: issue.key });
      if (!link) throw new MediaFixtureError('MEDIA_LINK_MISSING');
      record('fresh', link.freshTicketId);
      return { jiraKey: issue.key, freshId: link.freshTicketId };
    }
    detail.phase = 'fresh_description_fixture';
    const { ticketId, uploaded } = await createFreshFixture({ fresh, freshPlatform, rule, requesterId, record, save }, detail, marker, filename, bytes);
    await sourceFormat(() => fresh.updateTicket(ticketId, { description: freshImage(marker, uploaded, fresh) }));
    if ((await findLink({ freshTicketId: ticketId }))) throw new MediaFixtureError('MEDIA_FIXTURE_SYNC_RACE');
    const source = await snapshot('fresh', ticketId, marker, bytes, true);
    if (!source.inline || !source.text.includes(marker)) throw new MediaFixtureError('MEDIA_SOURCE_SHAPE_MISSING', true);
    detail.sourceAttachmentIds = resultFields(source).attachmentIds; save(detail);
    await fresh.updateTicket(ticketId, { tags: [mediaGates.freshTag] });
    detail.phase = 'fresh_description_sync';
    await manual({ freshTicketId: ticketId });
    const link = await findLink({ freshTicketId: ticketId });
    if (!link) throw new MediaFixtureError('MEDIA_LINK_MISSING');
    record('jira', link.jiraIssueKey);
    return { jiraKey: link.jiraIssueKey, freshId: ticketId };
  }

  /**
   * Two forced resyncs of the pair from the side the image was transferred to, back to its source (JFSHD-104), after the
   * replay: the path on which a forced Resync from Jira rewrote the source `<img>` of a Freshworks-origin pair (JFSHD-103).
   * Both descriptions must stay byte-identical (Freshworks HTML, Jira ADF) and neither side may get a comment, note or
   * file: comparing only the fixture's files and inline flags would miss a rewritten tag that drops `data-id` but still
   * renders. False when a resync did not run forced in that direction, so the scenario reports `skipped`.
   */
  async function forcedResyncs(spec, linkId, ids, detail) {
    detail.phase = 'forced_resync';
    const expected = spec.side === 'jira' ? 'FRESH_TO_JIRA' : 'JIRA_TO_FRESH';
    const before = await readPair(jira, fresh, ids);
    detail.resyncs = [];
    let underTest = true;
    for (let round = 0; round < 2; round++) {
      const { jobId, status, run } = await resyncPair(linkId, expected);
      const entry = { jobId, status, direction: run?.direction ?? null, triggerSource: run?.triggerSource ?? null, updatedFields: runUpdatedFields(run) };
      detail.resyncs.push(entry);
      save(detail);
      if (status !== 'COMPLETED') throw new MediaFixtureError('RESYNC_JOB_FAILED');
      if (entry.direction !== expected || entry.triggerSource !== 'MANUAL') underTest = false;
    }
    const changes = pairChanges(before, await readPair(jira, fresh, ids));
    detail.resyncChanges = ['freshDescriptionExact', ...pairWrites(changes)]
      .filter((name, index, names) => names.indexOf(name) === index && (Array.isArray(changes[name]) ? changes[name].length > 0 : changes[name]));
    // A description write that left the same bytes still means the comparison saw a change (as before JFSHD-103).
    if (detail.resyncs.some(row => row.updatedFields.includes('description'))) detail.resyncChanges.push('descriptionWritten');
    save(detail);
    if (detail.resyncChanges.length) throw new MediaFixtureError('RESYNC_NOT_QUIET');
    return underTest;
  }

  return async spec => {
    const description = spec.kind === 'description';
    const target = spec.side === 'jira' ? 'fresh' : 'jira';
    const marker = `${prefix} ${spec.name}`;
    const filename = `${prefix}-${spec.name}.${spec.kind === 'attachment' ? 'txt' : 'png'}`;
    const bytes = spec.kind === 'attachment' ? Buffer.from(marker) : mediaFixtureBytes(png, marker);
    const detail = { direction: `${spec.side}_to_${target}`, outcome: 'missing' };
    try {
      const { jiraKey, freshId } = description ? await prepareDescription(spec, marker, filename, bytes, detail) : pair;
      Object.assign(detail, { jiraKey, freshTicketId: freshId });
      save(detail);
      const entity = side => side === 'jira' ? jiraKey : freshId;
      const read = side => snapshot(side, entity(side), marker, bytes, description);
      const sync = side => manual(side === 'jira' ? { jiraKey } : { freshTicketId: freshId });
      const linkId = await verifyLink(jiraKey, freshId);
      if (!description) {
        await prepareComment(spec, marker, filename, bytes, detail);
        if (spec.side === 'fresh' && spec.kind !== 'attachment' && (await read(target)).comments.length) {
          throw new MediaFixtureError('MEDIA_FIXTURE_SYNC_RACE');
        }
        detail.phase = 'comment_sync';
        await sync(spec.side);
      }
      detail.phase = 'verify_delivery';
      const [source, destination] = await Promise.all([read(spec.side), read(target)]);
      const before = resultFields(destination);
      const original = resultFields(source);
      detail.sourceAttachmentIds = original.attachmentIds;
      detail.targetAttachmentIds = before.attachmentIds;
      detail.sourceCommentIds = original.commentIds;
      detail.targetCommentIds = before.commentIds;
      detail.bytesMatch = before.attachmentIds.length > 0;
      detail.outcome = classifyMedia(spec.kind === 'attachment' ? { ...before, inline: false } : before);
      if (spec.kind === 'attachment') detail.targetInlineReference = before.inline;
      save(detail);

      if (original.attachmentIds.length !== 1) throw new MediaFixtureError('MEDIA_SOURCE_ATTACHMENT_MISSING');
      if (before.attachmentIds.length > 1) throw new MediaFixtureError('MEDIA_DUPLICATE');
      if (description) {
        if (!destination.text.includes(marker)) throw new MediaFixtureError('MEDIA_DESCRIPTION_TEXT_MISSING');
      } else {
        verifyComment(spec, source, destination, ids);
        const freshNote = spec.side === 'fresh' ? source.comments[0] : destination.comments[0];
        const matchingFreshIds = spec.side === 'fresh' ? original.attachmentIds : before.attachmentIds;
        if (matchingFreshIds.length && !freshNote.attachments?.some(row => matchingFreshIds.includes(String(row.id)))) {
          throw new MediaFixtureError('MEDIA_COMMENT_ATTACHMENT_DETACHED');
        }
      }
      detail.phase = 'replay';
      await sync(target);
      await sync(spec.side);
      await verifyLink(jiraKey, freshId, linkId);
      const [replayedSource, replayedTarget] = await Promise.all([read(spec.side), read(target)]);
      if (!mediaReplayStable(original, resultFields(replayedSource)) || !mediaReplayStable(before, resultFields(replayedTarget))) {
        throw new MediaFixtureError('MEDIA_REPLAY_CHANGED');
      }
      if (spec.kind === 'attachment' && !detail.bytesMatch) throw new MediaFixtureError('MEDIA_ATTACHMENT_NOT_DELIVERED');
      if (['inline', 'private'].includes(spec.kind) && detail.outcome !== 'inline') throw new MediaFixtureError('MEDIA_INLINE_NOT_DELIVERED');
      if (description && detail.outcome === 'missing') throw new MediaFixtureError('MEDIA_DESCRIPTION_IMAGE_MISSING');
      // After the delivery checks, so a pair whose image never arrived reports that, not what a forced write did to it.
      if (description && !await forcedResyncs(spec, linkId, { jiraKey, freshId }, detail)) {
        return { ...detail, phase: 'verified', status: 'skipped', code: 'RESYNC_DIRECTION_NOT_UNDER_TEST' };
      }
      return { ...detail, phase: 'verified' };
    } catch (error) {
      // A sync job can create a partner and fail during a later media step. Record that partner too.
      if (description && (!detail.jiraKey || !detail.freshTicketId) && (detail.jiraKey || detail.freshTicketId)) {
        const query = detail.jiraKey ? { jiraKey: detail.jiraKey } : { freshTicketId: detail.freshTicketId };
        const link = await findLink(query, true).catch(() => null);
        if (link?.jiraIssueKey && link.freshTicketId) {
          detail.jiraKey = link.jiraIssueKey;
          detail.freshTicketId = link.freshTicketId;
          record('jira', link.jiraIssueKey);
          record('fresh', link.freshTicketId);
        }
      }
      return { ...detail,
        status: error.unsupported ? 'skipped' : 'failed',
        outcome: error.unsupported ? 'unsupported' : detail.outcome,
        code: error instanceof MediaFixtureError ? error.code : 'MEDIA_OPERATION_FAILED',
        httpStatus: Number(error.response?.status || error.status) || undefined
      };
    }
  };
}

/** Creates the Freshworks fixture ticket with the image attached and a text-only description; the caller embeds the image. */
async function createFreshFixture({ fresh, freshPlatform, rule, requesterId, record, save }, detail, marker, filename, bytes) {
  const form = new FormData();
  // Freshdesk routes new tickets by type; the sandbox has rules that differ only by it. Freshservice /tickets always creates incidents.
  const type = freshPlatform === 'freshdesk' && rule?.freshTicketType?.trim() ? { type: rule.freshTicketType.trim() } : {};
  // A Freshservice rule with a workspace finds new tickets only there.
  const workspace = freshPlatform === 'freshservice' && rule?.freshWorkspaceId ? { workspace_id: rule.freshWorkspaceId } : {};
  for (const [field, value] of Object.entries({ subject: marker, description: `<p>${marker}</p>`, requester_id: requesterId, status: 2, priority: 2, ...type, ...workspace })) {
    form.append(field, String(value));
  }
  form.append('attachments[]', bytes, { filename });
  const { data } = await sourceFormat(() => fresh.client.post('/api/v2/tickets', form, { headers: form.getHeaders() }));
  const ticket = data.ticket || data;
  record('fresh', ticket.id);
  detail.freshTicketId = ticket.id; save(detail);
  const stored = await fresh.getTicket(ticket.id);
  const uploaded = stored.attachments?.find(row => row.name === filename);
  if (!uploaded) throw new MediaFixtureError('MEDIA_SOURCE_ATTACHMENT_MISSING', true);
  return { ticketId: ticket.id, uploaded };
}

async function findBytes(candidates, download, bytes, marker) {
  const found = [];
  for (const row of candidates) {
    // Restrict reads to plausible fixture files. Recovery uploads can be renamed and drop the original filename.
    const name = String(row.name || row.file_name || row.filename || '');
    if (row.size != null ? Number(row.size) !== bytes.length : !name.includes(marker.split(' ')[0])) continue;
    if ((await download(row)).equals(bytes)) found.push(row);
  }
  return found;
}

function jiraVisibility(row) {
  const flag = row.properties?.find(property => property.key === 'sd.public.comment');
  if (row.visibility || flag?.value?.internal === true) return 'private';
  if (flag?.value?.internal === false) return 'public';
  return flag ? 'unknown' : 'unflagged';
}

function verifyComment(spec, source, destination, ids) {
  if (source.comments.length > 1 || destination.comments.length > 1) throw new MediaFixtureError('MEDIA_DUPLICATE');
  if (source.comments.length !== 1 || destination.comments.length !== 1) throw new MediaFixtureError('MEDIA_COMMENT_MISSING');
  const [original] = source.comments;
  const [copy] = destination.comments;
  const fromJira = spec.side === 'jira';
  const jiraRow = fromJira ? original : copy;
  const freshRow = fromJira ? copy : original;
  const jiraId = fromJira ? ids.jiraAuthorId : ids.jiraBotId;
  const freshId = fromJira ? ids.freshBotId : ids.freshAuthorId;
  const privateNote = spec.kind === 'private';
  if (jiraRow.author?.accountId !== jiraId || String(freshRow.user_id) !== String(freshId)) {
    throw new MediaFixtureError('MEDIA_AUTHOR_MISMATCH');
  }
  const visibility = jiraVisibility(jiraRow);
  if (freshRow.private !== privateNote || (privateNote ? visibility !== 'private' :
    visibility !== 'public' && (fromJira || visibility !== 'unflagged'))) {
    throw new MediaFixtureError('MEDIA_VISIBILITY_MISMATCH');
  }
}

// --- Image next to text (JFSHD-105) ---

/** Added by --image-next-to-text: a Freshworks description image inside a sentence, then quiet polls and resyncs. */
export const imageNextToTextCheck = 'fresh_inline_image_next_to_text_resync';

/**
 * A description with an image inside a sentence, in the editor's native block (Freshdesk stores blocks as `<div>`,
 * Freshservice as `<p>`). The text ends before and starts after the image with a space: whether Jira keeps those
 * spaces once the transfer splits the block is the open question of JFSHD-105.
 */
export function imageNextToTextHtml(platform, marker, { src, id, alt }) {
  const block = platform === 'freshdesk' ? 'div' : 'p';
  return `<${block}>${escapeHtml(marker)} The app shows: <img src="${escapeHtml(src)}" data-id="${escapeHtml(id)}" alt="${escapeHtml(alt)}"> Please help.</${block}>`;
}

const blockTags = new Set(['p', 'div', 'li', 'td', 'th', 'blockquote', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

/** The nearest block around the first `<img>` whose attributes `matches`, with its text before and after the image; null without one. */
export function imageBlockText(html, matches) {
  const document = parseDocument(html || '');
  const image = DomUtils.findOne(node => node.name === 'img' && matches(node.attribs), document.children, true);
  let block = image?.parent;
  while (block && !blockTags.has(block.name)) block = block.parent;
  if (!block) return null;
  let textBefore = '', textAfter = '', seen = false;
  const walk = node => {
    if (node === image) seen = true;
    else if (node.type === 'text' && seen) textAfter += node.data;
    else if (node.type === 'text') textBefore += node.data;
    else for (const child of node.children || []) walk(child);
  };
  walk(block);
  return { block: block.name, textBefore, textAfter };
}

const adfPlainText = node => node?.type === 'text' ? node.text || '' : (node?.content || []).map(adfPlainText).join('');

/**
 * How Jira stored a description whose image the transfer split out of its block: evidence for JFSHD-105, not a verdict.
 * Lists the top-level blocks and tells whether the paragraphs around the media node `mediaId` kept their edge spaces and
 * whether an empty paragraph ends the document (expected after a Freshservice `<p>`).
 */
export function splitAdfEvidence(doc, mediaId) {
  const nodes = doc?.content || [];
  const blocks = nodes.map(node => node.type === 'paragraph'
    ? { type: node.type, text: adfPlainText(node).slice(0, 200), empty: !node.content?.length }
    : { type: node.type });
  const index = mediaId ? nodes.findIndex(node => node.type === 'mediaSingle' && node.content?.some(child => child.attrs?.id === mediaId)) : -1;
  const text = at => index >= 0 && nodes[at]?.type === 'paragraph' ? adfPlainText(nodes[at]) : null;
  const before = text(index - 1), after = text(index + 1);
  return {
    blocks,
    mediaEmbedded: index >= 0,
    textBeforeKeepsTrailingSpace: before === null ? null : /\s$/.test(before),
    textAfterKeepsLeadingSpace: after === null ? null : /^\s/.test(after),
    trailingEmptyParagraph: blocks.at(-1)?.empty === true
  };
}

/** The text and the images of a Freshworks description, image URLs without their query: what a description write changes. */
export function freshDescriptionFingerprint(html) {
  const document = parseDocument(html || '');
  return {
    text: DomUtils.textContent(document).replace(/\s+/g, ' ').trim(),
    images: DomUtils.findAll(node => node.name === 'img', document.children)
      .map(node => ({ dataId: node.attribs['data-id'] ?? null, src: withoutQuery(node.attribs.src ?? ''), alt: node.attribs.alt ?? null }))
  };
}

/** Both records of a pair as the sync could have changed them; `issue` is kept for a later edit. */
async function readPair(jira, fresh, { jiraKey, freshId }) {
  const [issue, comments, ticket, notes] = await Promise.all([jira.getIssue(jiraKey), jira.getComments(jiraKey), fresh.getTicket(freshId), fresh.getConversations(freshId)]);
  const ids = rows => (rows || []).map(row => String(row.id)).sort();
  return {
    issue,
    jira: { updated: issue.fields?.updated ?? null, description: JSON.stringify(issue.fields?.description ?? null),
      commentIds: ids(comments), attachmentIds: ids(issue.fields?.attachment) },
    fresh: { updatedAt: ticket.updated_at ?? null, description: ticket.description || '', fingerprint: freshDescriptionFingerprint(ticket.description),
      noteIds: ids(notes), attachmentIds: [...new Set([...ids(ticket.attachments), ...ids(notes.flatMap(note => note.attachments || []))])].sort() }
  };
}

/** What changed on a pair between two readings: description changes, new comment, note and file ids, timestamps. */
export function pairChanges(before, after) {
  const added = (old, now) => now.filter(id => !old.includes(id));
  return {
    freshDescription: JSON.stringify(before.fresh.fingerprint) !== JSON.stringify(after.fresh.fingerprint),
    freshDescriptionExact: before.fresh.description !== after.fresh.description,
    freshUpdatedAt: before.fresh.updatedAt !== after.fresh.updatedAt,
    freshNotes: added(before.fresh.noteIds, after.fresh.noteIds),
    freshAttachments: added(before.fresh.attachmentIds, after.fresh.attachmentIds),
    jiraDescription: before.jira.description !== after.jira.description,
    jiraUpdated: before.jira.updated !== after.jira.updated,
    jiraComments: added(before.jira.commentIds, after.jira.commentIds),
    jiraAttachments: added(before.jira.attachmentIds, after.jira.attachmentIds)
  };
}

/** The changes that are writes; updated timestamps and a description that re-reads differently but means the same are evidence only. */
export function pairWrites(changes) {
  return ['freshDescription', 'freshNotes', 'freshAttachments', 'jiraDescription', 'jiraComments', 'jiraAttachments']
    .filter(name => Array.isArray(changes[name]) ? changes[name].length > 0 : changes[name]);
}

/**
 * Milliseconds of a Hub API timestamp. `createdAt` and `updatedAt` of GET /api/queue are SQLite CURRENT_TIMESTAMP text
 * (`YYYY-MM-DD HH:MM:SS`), UTC without a zone, which `Date.parse` alone reads as local time; the dashboard reads it as UTC too.
 */
const apiTimeMs = value => {
  const raw = String(value ?? '');
  return Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(raw) ? `${raw.replace(' ', 'T')}Z` : raw);
};

/** The fields the log run of a job (GET /api/logs/runs) lists as written: `updatedFields` of its UPDATE_TICKET / UPDATE_ISSUE entries. */
const runUpdatedFields = run => (run?.entries || []).flatMap(row => row.payload?.updatedFields || []);

/** Rows of GET /api/queue that belong to the pair: the entity label is its Jira key or #ticket id, then the rule id. */
export function pairJobs(jobs, { jiraKey, freshId, integrationId }) {
  return jobs.filter(job => {
    const [entity, rule] = String(job.entity || '').split(' ');
    return rule === integrationId && (entity === jiraKey || entity === `#${freshId}`);
  });
}

/** True once both directions of the rule completed a polling cycle that started at or after `since` (the cursor is its start). */
export function pollingCycleSince(states, integrationId, since) {
  return ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'].every(direction => states.some(state => state.integrationId === integrationId &&
    state.direction === direction && Date.parse(state.cursor) >= since && Date.parse(state.lastCompletedAt) >= since));
}

/** A copy of the Jira description with `suffix` added to the text right after the media node `mediaId`; null without such text. */
export function editTextAfterImage(doc, mediaId, suffix) {
  const copy = structuredClone(doc);
  const index = copy?.content?.findIndex(node => node.type === 'mediaSingle' && node.content?.some(child => child.attrs?.id === mediaId)) ?? -1;
  const after = index >= 0 ? copy.content[index + 1] : undefined;
  const text = after?.type === 'paragraph' ? after.content?.findLast(node => node.type === 'text') : undefined;
  if (!text) return null;
  text.text += suffix;
  return copy;
}

/** Cleanup of the links a scenario created: each is deleted once both of its records were; the outcome goes to `cleanup`. */
export async function deleteScenarioLinks(links, cleanup, deleteLink) {
  for (const link of links) {
    if (cleanup[`jira:${link.jiraIssueKey}`] === 'deleted' && cleanup[`fresh:${link.freshTicketId}`] === 'deleted') {
      cleanup[`link:${link.id}`] = await deleteLink(link.id);
    }
  }
}

/**
 * JFSHD-105 live check. Creates a Freshworks ticket whose description holds an image next to text in one block, staged
 * before the creation tag, and lets the Hub create the Jira issue. Records how Jira stored the split block, then checks
 * that an ordinary polling cycle writes nothing, counting every job of the pair after the creation job (`manual`
 * resolves to the id of the job it ran). With `resyncWholeRule` it queues a forced Resync through
 * POST /api/integrations/:id/resync, the only API that queues RESYNC_LINK (forceFieldSync) for an existing pair: every
 * link of the rule is resynced, so the runner runs this check last. With `editNextToImage` it edits the Jira text after the image and checks that Freshworks
 * keeps the image. Never changes the rule.
 */
export async function imageNextToTextScenario({ jira, fresh, freshPlatform, rule, integrationId, requesterId, prefix, png, mediaGates,
  manual, findLink, record, recordLink, trackJob, api, adfToText, checkAbort, pause, save, resyncWholeRule = false, editNextToImage = false }) {
  const marker = `${prefix} ${imageNextToTextCheck}`;
  const filename = `${prefix}-${imageNextToTextCheck}.png`;
  const bytes = mediaFixtureBytes(png, marker);
  const detail = { direction: 'fresh_to_jira', steps: [] };
  const step = entry => { detail.steps.push(entry); save(detail); return entry; };
  const waitFor = async read => {
    for (;;) {
      checkAbort();
      const value = await read();
      if (value) return value;
      await pause();
    }
  };
  // Waiting and running jobs are read in full; for finished ones the newest page is enough, or with `newerThan` (ms)
  // the pages down to a job updated before it (the queue lists the newest update first).
  const listJobs = async (status, pages = 20, newerThan) => {
    const jobs = [];
    for (let page = 0; page < pages; page++) {
      const { jobs: rows = [], total = 0 } = await api('GET', `/queue?status=${status}&limit=200&offset=${page * 200}`);
      jobs.push(...rows);
      if (!rows.length || jobs.length >= total || (newerThan !== undefined && apiTimeMs(rows.at(-1).updatedAt) < newerThan)) break;
    }
    return jobs;
  };
  const activeJobs = async () => [...await listJobs('PENDING'), ...await listJobs('PROCESSING')];
  let notFromJira = false;
  try {
    detail.phase = 'fresh_description_fixture';
    const { ticketId, uploaded } = await createFreshFixture({ fresh, freshPlatform, rule, requesterId, record, save }, detail, marker, filename, bytes);
    const references = attrs => imgReferencesFile(attrs, uploaded, fresh);
    await sourceFormat(() => fresh.updateTicket(ticketId, { description: imageNextToTextHtml(freshPlatform, marker,
      { src: fresh.getAttachmentPageUrl(Number(uploaded.id)), id: uploaded.id, alt: uploaded.name }) }));
    if (await findLink({ freshTicketId: ticketId })) throw new MediaFixtureError('MEDIA_FIXTURE_SYNC_RACE');
    const source = imageBlockText((await fresh.getTicket(ticketId)).description, references);
    detail.source = source; save(detail);
    if (!source?.textBefore.trim() || !source.textAfter.trim()) throw new MediaFixtureError('MEDIA_SOURCE_SHAPE_MISSING', true);
    await fresh.updateTicket(ticketId, { tags: [mediaGates.freshTag] });
    detail.phase = 'fresh_description_sync';
    // The polling step counts every job of the pair that finishes from here on except the creation job itself: a poll
    // of the record queued during the creation waits for it and runs right after it, so it can finish before `manual`
    // sees the creation complete.
    const creationFrom = Date.now();
    const finishedBefore = new Set([...await listJobs('COMPLETED', 1), ...await listJobs('FAILED', 1)].map(job => job.id));
    const creationJobId = await manual({ freshTicketId: ticketId });
    const link = await findLink({ freshTicketId: ticketId });
    if (!link) throw new MediaFixtureError('MEDIA_LINK_MISSING');
    record('jira', link.jiraIssueKey);
    recordLink(link);
    const pair = { jiraKey: link.jiraIssueKey, freshId: ticketId, integrationId };
    Object.assign(detail, { jiraKey: pair.jiraKey, linkId: link.id }); save(detail);

    detail.phase = 'verify_transfer';
    // The baseline of the polling step: the pair as the creation left it, read before the transfer is checked.
    const created = await readPair(jira, fresh, pair);
    const { issue } = created;
    const [copy] = await findBytes(issue.fields?.attachment || [], row => jira.downloadAttachment(row.content), bytes, marker);
    if (!copy) throw new MediaFixtureError('MEDIA_DESCRIPTION_IMAGE_MISSING');
    const mediaId = await jira.getAttachmentMediaId(String(copy.id));
    if (!mediaId) throw new MediaFixtureError('MEDIA_JIRA_UUID_UNAVAILABLE', true);
    detail.jiraAttachmentId = String(copy.id);
    detail.jiraAdf = splitAdfEvidence(issue.fields?.description, mediaId); save(detail);
    if (!detail.jiraAdf.mediaEmbedded) throw new MediaFixtureError('MEDIA_INLINE_NOT_DELIVERED');

    detail.phase = 'ordinary_polling';
    if ((await api('GET', '/settings/maintenance')).paused) throw new MediaFixtureError('MAINTENANCE_PAUSED', true);
    const since = Date.now();
    await waitFor(async () => pollingCycleSince((await api('GET', '/polling/status')).states || [], integrationId, since));
    await waitFor(async () => !pairJobs(await activeJobs(), pair).length);
    // The queue keeps whole seconds: count from the second the creation was requested in, without the jobs that had
    // finished before that request and without the creation job.
    const from = creationFrom - creationFrom % 1000;
    const finishedSince = async status => pairJobs(await listJobs(status, 20, from), pair)
      .filter(job => apiTimeMs(job.updatedAt) >= from && !finishedBefore.has(job.id) && job.id !== creationJobId);
    const failed = await finishedSince('FAILED');
    const runs = [];
    for (const job of [...await finishedSince('COMPLETED'), ...failed]) {
      const [run] = (await api('GET', `/logs/runs?runId=${encodeURIComponent(job.id)}`)).runs || [];
      runs.push({ jobId: job.id, type: job.type, direction: run?.direction ?? null, updatedFields: runUpdatedFields(run) });
    }
    const polled = pairChanges(created, await readPair(jira, fresh, pair));
    step({ step: 'ordinary_polling', changes: polled, writes: pairWrites(polled), failedJobs: failed.map(job => job.id), runs });
    if (failed.length) throw new MediaFixtureError('POLL_JOB_FAILED');
    // A description write that keeps the text and the tags (a block split) leaves the fingerprint unchanged; its log shows it.
    if (pairWrites(polled).length || runs.some(run => run.updatedFields.includes('description'))) throw new MediaFixtureError('POLL_NOT_QUIET');

    if (!resyncWholeRule) step({ step: 'forced_resync', status: 'not_requested' });
    else {
      detail.phase = 'forced_resync';
      const finished = new Set([...await listJobs('COMPLETED', 1), ...await listJobs('FAILED', 1)].map(job => job.id));
      const before = await readPair(jira, fresh, pair);
      const response = await api('POST', `/integrations/${encodeURIComponent(integrationId)}/resync`);
      const entry = step({ step: 'forced_resync', links: response.total, queued: response.queued, alreadyQueued: response.alreadyQueued });
      const job = await waitFor(async () => pairJobs([...await activeJobs(), ...await listJobs('COMPLETED', 1), ...await listJobs('FAILED', 1)], pair)
        .find(row => row.type === 'RESYNC_LINK' && !finished.has(row.id)));
      const tracked = { id: job.id, status: job.status };
      trackJob(tracked);
      await waitFor(async () => {
        tracked.status = (await api('GET', `/queue/jobs/${encodeURIComponent(job.id)}`)).job?.status || 'UNKNOWN';
        return ['COMPLETED', 'FAILED'].includes(tracked.status);
      });
      const [run] = (await api('GET', `/logs/runs?runId=${encodeURIComponent(job.id)}`)).runs || [];
      const changes = pairChanges(before, await readPair(jira, fresh, pair));
      Object.assign(entry, { jobId: job.id, jobStatus: tracked.status, direction: run?.direction ?? null, runStatus: run?.status ?? null,
        updatedFields: runUpdatedFields(run), changes, writes: pairWrites(changes) });
      // The other links of the rule are resynced as well. This check runs last, so they are counted, not awaited.
      entry.ruleResyncStillActive = (await activeJobs()).filter(row => row.type === 'RESYNC_LINK' && String(row.entity || '').split(' ')[1] === integrationId).length;
      save(detail);
      if (tracked.status === 'FAILED') throw new MediaFixtureError('RESYNC_JOB_FAILED');
      // LAST_WINS resyncs from the side updated last; only a resync from Jira exercises JFSHD-105.
      if (entry.direction !== 'JIRA_TO_FRESH') notFromJira = true;
      else if (entry.updatedFields.includes('description') || entry.writes.length) throw new MediaFixtureError('FORCED_RESYNC_NOT_QUIET');
    }

    if (!editNextToImage) step({ step: 'jira_edit', status: 'not_requested' });
    else {
      detail.phase = 'jira_edit';
      const suffix = ' Edited in Jira.';
      const before = await readPair(jira, fresh, pair);
      const edited = editTextAfterImage(before.issue.fields?.description, mediaId, suffix);
      if (!edited) throw new MediaFixtureError('JIRA_EDIT_TARGET_MISSING', true);
      await jira.updateIssue(pair.jiraKey, { description: edited });
      await waitFor(async () => adfToText((await jira.getIssue(pair.jiraKey)).fields?.description).includes(suffix.trim()));
      await manual({ jiraKey: pair.jiraKey });
      const after = await readPair(jira, fresh, pair);
      const changes = pairChanges(before, after);
      const { text, images } = after.fresh.fingerprint;
      const same = (a, b) => a.dataId === b.dataId && a.src === b.src && a.alt === b.alt;
      const entry = step({ step: 'jira_edit', written: text.includes(suffix.trim()),
        imageKept: Boolean(imageBlockText(after.fresh.description, references)), placeholder: text.includes('[Image:'),
        // JFSHD-105 puts back the tag Freshworks held: same data-id, URL (without its query) and alt as before the edit.
        tagKept: before.fresh.fingerprint.images.every(image => images.some(other => same(image, other))),
        dataIdKept: images.some(image => image.dataId === String(uploaded.id)), altKept: images.some(image => image.alt === uploaded.name),
        changes, writes: pairWrites(changes) });
      if (!entry.written) throw new MediaFixtureError('JIRA_EDIT_NOT_WRITTEN');
      if (!entry.imageKept || entry.placeholder) throw new MediaFixtureError('JIRA_EDIT_LOST_IMAGE');
      if (!entry.tagKept) throw new MediaFixtureError('JIRA_EDIT_TAG_CHANGED');
      if (['freshNotes', 'freshAttachments', 'jiraComments', 'jiraAttachments'].some(name => entry.writes.includes(name))) {
        throw new MediaFixtureError('JIRA_EDIT_EXTRA_WRITES');
      }
    }
    return { ...detail, phase: 'verified', ...(notFromJira ? { status: 'skipped', code: 'RESYNC_NOT_FROM_JIRA' } : {}) };
  } catch (error) {
    // The creation job can create the Jira issue and fail later. Record that partner too.
    if (detail.freshTicketId && !detail.jiraKey) {
      const link = await findLink({ freshTicketId: detail.freshTicketId }, true).catch(() => null);
      if (link?.jiraIssueKey) {
        detail.jiraKey = link.jiraIssueKey;
        record('jira', link.jiraIssueKey);
        recordLink(link);
      }
    }
    return { ...detail,
      status: error.unsupported ? 'skipped' : 'failed',
      code: error instanceof MediaFixtureError ? error.code : 'MEDIA_OPERATION_FAILED',
      httpStatus: Number(error.response?.status || error.status) || undefined
    };
  }
}
