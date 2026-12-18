import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyMedia, deleteScenarioLinks, editTextAfterImage, freshDescriptionFingerprint, imageBlockText, imageNextToTextCheck, imageNextToTextHtml,
  imageNextToTextScenario, mediaChecks, mediaFixtureBytes, mediaReplayStable, mediaScenarioRunner, mediaStagingAllowed, pairChanges, pairJobs,
  pairWrites, pollingCycleSince, splitAdfEvidence } from './live-media-checks.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0mUAAAAASUVORK5CYII=', 'base64');

test('media fixtures have distinct bytes and retain the PNG header and IEND chunk', () => {
  const first = mediaFixtureBytes(png, 'first');
  assert.notDeepEqual(first, mediaFixtureBytes(png, 'second'));
  assert.deepEqual(first.subarray(0, 8), png.subarray(0, 8));
  assert.deepEqual(first.subarray(-12), png.subarray(-12));
});

test('classifies inline, bare attachment, placeholder and missing media independently of text delivery', () => {
  assert.equal(classifyMedia({ inline: true, attachmentIds: ['7'], placeholder: false }), 'inline');
  assert.equal(classifyMedia({ inline: false, attachmentIds: ['7'], placeholder: true }), 'attachment_only');
  assert.equal(classifyMedia({ inline: false, attachmentIds: [], placeholder: true }), 'placeholder_only');
  assert.equal(classifyMedia({ inline: true, attachmentIds: [], placeholder: false }), 'missing');
});

test('replay checks identity and representation without relying on provider order', () => {
  const original = { commentIds: ['3'], attachmentIds: ['9', '7'], inline: true, placeholder: false };
  assert.equal(mediaReplayStable(original, { ...original, attachmentIds: [7, 9] }), true);
  assert.equal(mediaReplayStable(original, { ...original, attachmentIds: ['7', '9', '9'] }), false);
  assert.equal(mediaReplayStable(original, { ...original, commentIds: ['4'] }), false);
  assert.equal(mediaReplayStable(original, { ...original, inline: false }), false);
});

test('staged descriptions require gates that reject the draft and accept the final record on both sides', () => {
  const mediaGates = { jiraLabel: 'custom-label', freshTag: 'custom tag' };
  const jira = { newItems: [{ field: 'labels', value: mediaGates.jiraLabel }] };
  const fresh = { newItems: [{ field: 'tags', value: mediaGates.freshTag }] };
  const rule = { triggerFilters: { jiraFilters: jira, freshFilters: fresh } };
  const matches = (record, filters = []) => filters.every(filter => (record.fields || record)[filter.field].includes(filter.value));
  assert.equal(mediaStagingAllowed(rule, matches, mediaGates), true);
  assert.equal(mediaStagingAllowed(
    { triggerFilters: { jiraFilters: { newItems: [{ field: 'labels', value: 'invalid label' }] }, freshFilters: fresh } },
    matches,
    { ...mediaGates, jiraLabel: 'invalid label' }
  ), false);
  assert.equal(mediaStagingAllowed(rule, matches, { jiraLabel: 'freshservice-integration', freshTag: 'escalate' }), false);
  assert.equal(mediaStagingAllowed({ ...rule, filterJiraJql: 'test' }, matches, mediaGates), false);
  assert.equal(mediaStagingAllowed({ triggerFilters: { jiraFilters: jira, freshFilters: {} } }, matches, mediaGates), false);
  assert.equal(mediaStagingAllowed({ triggerFilters: { jiraFilters: { ...jira, synced: jira.newItems }, freshFilters: fresh } }, matches, mediaGates), false);
});

function freshFileScenario({ duplicateOnReplay = false, omitTargetFile = false } = {}) {
  const comments = [], notes = [], files = [];
  let payload, sourceSyncs = 0;
  const runCheck = mediaScenarioRunner({
    jira: { getIssue: async () => ({ fields: { attachment: files } }), getComments: async () => comments,
      downloadAttachment: async () => payload },
    fresh: { getTicket: async () => ({ attachments: [] }), getConversations: async () => notes,
      downloadAttachment: async () => payload, getAttachmentPageUrl: () => 'https://example.invalid/files/8' },
    freshAuthor: { addNote: async (_id, body, isPrivate, [file]) => {
      payload = file.buffer;
      const note = { id: 8, user_id: 12, body, private: isPrivate,
        attachments: [{ id: 21, size: payload.length, name: file.filename }] };
      notes.push(note);
      return note;
    } },
    ids: { freshAuthorId: 12, jiraBotId: 'bot' },
    prefix: 'fixture', pair: { jiraKey: 'T-1', freshId: 7 },
    manual: async ({ freshTicketId }) => {
      if (!freshTicketId) return;
      if (++sourceSyncs === 1) {
        comments.push({ id: '6', author: { accountId: 'bot' }, body: notes[0].body });
        if (!omitTargetFile) files.push({ id: '4', size: payload.length, content: 'provider link' });
      } else if (duplicateOnReplay) files.push({ ...files[0], id: '5' });
    },
    findLink: async () => ({ id: 'link', jiraIssueKey: 'T-1', freshTicketId: 7 }),
    adfToText: value => typeof value === 'string' ? value : '', checkAbort() {}, save() {}
  });
  return () => runCheck(mediaChecks.find(spec => spec.name === 'fresh_comment_attachment_to_jira'));
}

test('checks the real byte match and marks a missing comment attachment as failed', async () => {
  const delivered = await freshFileScenario()();
  assert.equal(delivered.phase, 'verified');
  assert.equal(delivered.outcome, 'attachment_only');
  assert.equal(delivered.bytesMatch, true);

  const missing = await freshFileScenario({ omitTargetFile: true })();
  assert.equal(missing.status, 'failed');
  assert.equal(missing.outcome, 'missing');
  assert.equal(missing.code, 'MEDIA_ATTACHMENT_NOT_DELIVERED');
});

test('flags a new same-byte attachment after reverse replay', async () => {
  const result = await freshFileScenario({ duplicateOnReplay: true })();
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'MEDIA_REPLAY_CHANGED');
});

/**
 * The Jira description fixture with its Freshworks partner. `onResync(direction, world)` stands in for one forced resync of
 * the pair and returns the job status and log run; by default the job completes in the requested direction and writes nothing.
 */
function jiraDescriptionScenario(onResync, { deliver = true } = {}) {
  const issue = { key: 'T-3', fields: { attachment: [] } };
  const ticket = { attachments: [] };
  const notes = [], records = [], resyncs = [];
  const link = { id: 'link', jiraIssueKey: issue.key, freshTicketId: 15 };
  let marker, payload, linked = false;
  const world = { issue, ticket, notes };
  const runCheck = mediaScenarioRunner({
    jira: {
      createIssue: async ({ summary }) => { marker = summary; return issue; },
      addAttachment: async (_key, filename, bytes) => {
        payload = bytes;
        issue.fields.attachment.push({ id: '10', filename, size: bytes.length, content: 'provider attachment' });
        return issue.fields.attachment;
      },
      getAttachmentMediaId: async () => 'media-id',
      getIssue: async () => structuredClone(issue),
      getComments: async () => [],
      updateIssue: async (_key, fields) => { Object.assign(issue.fields, fields); },
      downloadAttachment: async () => payload
    },
    fresh: { getTicket: async () => structuredClone(ticket), getConversations: async () => structuredClone(notes),
      downloadAttachment: async () => payload, getAttachmentPageUrl: () => 'https://example.invalid/attachments/21' },
    rule: { jiraProjectKey: 'T', jiraIssueType: 'Task' },
    prefix: 'fixture', png, mediaGates: { jiraLabel: 'custom-label', freshTag: 'custom tag' },
    findLink: async () => linked ? link : null,
    manual: async () => {
      assert.deepEqual(issue.fields.labels, ['custom-label']);
      if (linked) return;
      linked = true;
      if (!deliver) { ticket.description = `<p>${marker}</p>`; return; }
      ticket.description = `<p>${marker}</p><p>[Image: fixture.png]</p>`;
      notes.push({ id: 30, attachments: [{ id: '21', name: 'fixture.png', size: payload.length }] });
    },
    resyncPair: async (linkId, direction) => {
      resyncs.push([linkId, direction]);
      const jobId = `job-${resyncs.length}`;
      return onResync?.(direction, world) ?? { jobId, status: 'COMPLETED', run: { direction, triggerSource: 'MANUAL', entries: [] } };
    },
    adfToText: doc => doc?.content?.[0]?.text || '',
    textToAdf: text => ({ type: 'doc', content: [{ text }] }),
    record: (...entry) => records.push(entry), checkAbort() {}, save() {}
  });
  return { world, records, resyncs, run: () => runCheck(mediaChecks.find(spec => spec.name === 'jira_description_inline_on_create')) };
}

test('a file in a Freshservice note counts for description delivery without claiming inline rendering', async () => {
  const scenario = jiraDescriptionScenario();
  const result = await scenario.run();
  assert.equal(result.phase, 'verified');
  assert.equal(result.status, undefined);
  assert.equal(result.outcome, 'attachment_only');
  assert.equal(result.bytesMatch, true);
  assert.deepEqual(result.targetAttachmentIds, ['21']);
  assert.deepEqual(scenario.records, [['jira', 'T-3'], ['fresh', 15]]);
  // Two forced resyncs of the pair from the target back to the source, both quiet.
  assert.deepEqual(scenario.resyncs, [['link', 'FRESH_TO_JIRA'], ['link', 'FRESH_TO_JIRA']]);
  assert.deepEqual(result.resyncs.map(row => [row.jobId, row.status, row.direction]), [['job-1', 'COMPLETED', 'FRESH_TO_JIRA'], ['job-2', 'COMPLETED', 'FRESH_TO_JIRA']]);
  assert.deepEqual(result.resyncChanges, []);
});

test('a forced resync that rewrites a description or adds a note, comment or file fails the description check', async () => {
  const writes = {
    // The JFSHD-103 rewrite: the tag still renders, so only the exact HTML shows it.
    freshDescriptionExact: world => { world.ticket.description = world.ticket.description.replace('<p>[Image', '<p> [Image'); },
    freshNotes: world => { world.notes.push({ id: 31, attachments: [] }); },
    freshAttachments: world => { world.ticket.attachments.push({ id: 22 }); },
    jiraDescription: world => { world.issue.fields.description = { type: 'doc', content: [{ text: 'rewritten' }] }; },
    jiraAttachments: world => { world.issue.fields.attachment.push({ id: '11' }); }
  };
  for (const [name, write] of Object.entries(writes)) {
    const scenario = jiraDescriptionScenario((direction, world) => {
      write(world);
      return { jobId: 'job', status: 'COMPLETED', run: { direction, triggerSource: 'MANUAL', entries: [] } };
    });
    const result = await scenario.run();
    assert.equal(result.status, 'failed', name);
    assert.equal(result.code, 'RESYNC_NOT_QUIET', name);
    assert.ok(result.resyncChanges.includes(name), `${name}: ${result.resyncChanges}`);
  }
  // A description write that restored the same bytes is still a write: the job's log run lists it.
  {
    const scenario = jiraDescriptionScenario(direction => ({ jobId: 'job', status: 'COMPLETED',
      run: { direction, triggerSource: 'MANUAL', entries: [{ payload: { updatedFields: ['summary', 'description'] } }] } }));
    const result = await scenario.run();
    assert.deepEqual([result.status, result.code, result.resyncChanges], ['failed', 'RESYNC_NOT_QUIET', ['descriptionWritten']]);
  }
});

test('a description image that never arrived is reported as such, without forced resyncs of the pair', async () => {
  const scenario = jiraDescriptionScenario(undefined, { deliver: false });
  const result = await scenario.run();
  assert.deepEqual([result.status, result.code, result.outcome], ['failed', 'MEDIA_DESCRIPTION_IMAGE_MISSING', 'missing']);
  assert.deepEqual(scenario.resyncs, []);
});

test('a failed resync job fails the check, and a resync that did not run forced in the direction under test skips it', async () => {
  const failed = await jiraDescriptionScenario(() => ({ jobId: 'job', status: 'FAILED', run: null })).run();
  assert.deepEqual([failed.status, failed.code, failed.resyncs.length], ['failed', 'RESYNC_JOB_FAILED', 1]);

  for (const run of [null, { direction: 'JIRA_TO_FRESH', triggerSource: 'MANUAL', entries: [] }, { direction: 'FRESH_TO_JIRA', triggerSource: 'RESYNC_CHECKS', entries: [] }]) {
    const result = await jiraDescriptionScenario(() => ({ jobId: 'job', status: 'COMPLETED', run })).run();
    assert.deepEqual([result.status, result.phase, result.code], ['skipped', 'verified', 'RESYNC_DIRECTION_NOT_UNDER_TEST'], JSON.stringify(run));
    assert.equal(result.resyncs.length, 2);
  }
});

test('Freshworks description staging writes the configured tag only after its image is ready', async () => {
  const marker = 'fixture fresh_description_inline_on_create';
  const filename = 'fixture-fresh_description_inline_on_create.png';
  const bytes = mediaFixtureBytes(png, marker);
  const attachment = { id: 21, name: filename, size: bytes.length };
  const ticket = { id: 15, attachments: [attachment] };
  const updates = [];
  const runCheck = mediaScenarioRunner({
    fresh: {
      client: { post: async () => ({ data: { ticket } }) },
      getTicket: async () => ticket, getConversations: async () => [],
      downloadAttachment: async () => bytes,
      getAttachmentPageUrl: () => 'https://example.invalid/attachments/21',
      updateTicket: async (_id, fields) => { updates.push(fields); Object.assign(ticket, fields); }
    },
    mediaGates: { jiraLabel: 'custom-label', freshTag: 'custom tag' },
    requesterId: 1, prefix: 'fixture', png,
    findLink: async () => null, manual: async () => {}, record() {}, checkAbort() {}, save() {}
  });
  const result = await runCheck(mediaChecks.find(spec => spec.name === 'fresh_description_inline_on_create'));
  assert.equal(result.code, 'MEDIA_LINK_MISSING');
  assert.equal(updates.length, 2);
  assert.match(updates[0].description, /<img/);
  assert.deepEqual(updates[1], { tags: ['custom tag'] });
});

test('a private Freshworks note delivers its inline image to an internal Jira comment', async () => {
  let bytes;
  const url = 'https://example.invalid/attachments/21';
  const notes = [], comments = [], files = [];
  let syncs = 0;
  const runCheck = mediaScenarioRunner({
    jira: { getIssue: async () => ({ fields: { attachment: files } }), getComments: async () => comments,
      downloadAttachment: async () => bytes, getAttachmentMediaId: async () => 'media-id' },
    fresh: { getTicket: async () => ({ attachments: [] }), getConversations: async () => notes,
      downloadAttachment: async () => bytes, getAttachmentPageUrl: () => url },
    freshAuthor: {
      addNote: async (_id, body, isPrivate, [file]) => {
        bytes = file.buffer;
        const note = { id: 8, user_id: 12, body, private: isPrivate, attachments: [{ id: 21, size: file.buffer.length, name: file.filename, attachment_url: url }] };
        notes.push(note);
        return note;
      },
      updateNote: async (_id, body) => { notes[0].body = body; }
    },
    ids: { freshAuthorId: 12, jiraBotId: 'bot' },
    prefix: 'fixture', png, pair: { jiraKey: 'T-1', freshId: 7 },
    manual: async ({ freshTicketId }) => {
      if (!freshTicketId || ++syncs > 1) return;
      comments.push({ id: '6', author: { accountId: 'bot' }, body: { type: 'doc', marker: 'fixture fresh_private_inline_to_jira', content: [{ type: 'mediaSingle', content: [{ type: 'media', attrs: { id: 'media-id' } }] }] }, properties: [{ key: 'sd.public.comment', value: { internal: true } }] });
      files.push({ id: '4', size: bytes.length, content: 'provider link' });
    },
    findLink: async () => ({ id: 'link', jiraIssueKey: 'T-1', freshTicketId: 7 }),
    adfToText: value => value?.marker || '',
    checkAbort() {}, save() {}
  });
  const result = await runCheck(mediaChecks.find(spec => spec.name === 'fresh_private_inline_to_jira'));
  assert.equal(result.code, undefined);
  assert.equal(result.phase, 'verified');
  assert.equal(result.outcome, 'inline');
  assert.equal(result.bytesMatch, true);
});

test('Freshdesk description fixture sends the rule ticket type, the Freshservice one the rule workspace', async () => {
  const marker = 'fixture fresh_description_inline_on_create';
  const bytes = mediaFixtureBytes(png, marker);
  const run = async freshPlatform => {
    let form;
    const ticket = { id: 15, attachments: [{ id: 21, name: 'fixture-fresh_description_inline_on_create.png', size: bytes.length }] };
    const runCheck = mediaScenarioRunner({
      fresh: { client: { post: async (_url, body) => { form = body; return { data: ticket }; } },
        getTicket: async () => ticket, getConversations: async () => [], downloadAttachment: async () => bytes,
        getAttachmentPageUrl: () => 'https://example.invalid/attachments/21',
        updateTicket: async (_id, fields) => { Object.assign(ticket, fields); } },
      freshPlatform, rule: { freshTicketType: 'Service Request', freshWorkspaceId: 3 }, mediaGates: { freshTag: 't' },
      requesterId: 1, prefix: 'fixture', png, findLink: async () => null, manual: async () => {}, record() {}, checkAbort() {}, save() {}
    });
    await runCheck(mediaChecks.find(spec => spec.name === 'fresh_description_inline_on_create'));
    return form.getBuffer().toString();
  };
  const desk = await run('freshdesk');
  assert.match(desk, /name="type"\r\n\r\nService Request/);
  assert.doesNotMatch(desk, /name="workspace_id"/);
  const service = await run('freshservice');
  assert.doesNotMatch(service, /name="type"/);
  assert.match(service, /name="workspace_id"\r\n\r\n3\r\n/);
});

test('Freshdesk attachments are downloaded from attachment_url, never from the Freshservice-only endpoint', async () => {
  const marker = 'fixture fresh_comment_attachment_to_jira';
  const bytes = Buffer.from(marker);
  const urls = [];
  const notes = [{ id: 8, user_id: 12, private: false, body: marker, attachments: [{ id: 21, size: bytes.length, name: 'fixture-x.txt' }] }];
  const runCheck = mediaScenarioRunner({
    jira: { getIssue: async () => ({ fields: { attachment: [] } }), getComments: async () => [], downloadAttachment: async () => bytes },
    fresh: { getTicket: async () => ({ attachments: [] }), getConversations: async () => notes,
      downloadAttachment: async url => { urls.push(url); return bytes; }, getAttachmentPageUrl: () => null },
    freshPlatform: 'freshdesk', freshAuthor: { addNote: async () => notes[0] }, ids: {},
    prefix: 'fixture', pair: { jiraKey: 'T-1', freshId: 7 }, manual: async () => {},
    findLink: async () => ({ id: 'link', jiraIssueKey: 'T-1', freshTicketId: 7 }),
    adfToText: () => '', checkAbort() {}, save() {}
  });
  const result = await runCheck(mediaChecks.find(spec => spec.name === 'fresh_comment_attachment_to_jira'));
  assert.equal(result.code, 'MEDIA_ATTACHMENT_URL_MISSING');
  assert.deepEqual(urls, []);
});

// --- Image next to text (JFSHD-105) ---

const para = text => ({ type: 'paragraph', content: text ? [{ type: 'text', text }] : [] });
const mediaBlock = id => ({ type: 'mediaSingle', attrs: { layout: 'center' }, content: [{ type: 'media', attrs: { id, type: 'file', collection: '' } }] });

test('image-next-to-text fixture uses the native block of each platform and keeps the spaces around the image', () => {
  const image = { src: 'https://example.invalid/helpdesk/attachments/21', id: 21, alt: 'a "b".png' };
  const service = imageNextToTextHtml('freshservice', 'm', image);
  assert.equal(service, '<p>m The app shows: <img src="https://example.invalid/helpdesk/attachments/21" data-id="21" alt="a &quot;b&quot;.png"> Please help.</p>');
  assert.equal(imageNextToTextHtml('freshdesk', 'm', image), service.replace('<p>', '<div>').replace('</p>', '</div>'));
  const matches = attrs => attrs['data-id'] === '21';
  assert.deepEqual(imageBlockText(service, matches), { block: 'p', textBefore: 'm The app shows: ', textAfter: ' Please help.' });
  assert.deepEqual(imageBlockText('<div>Before</div><div><span><img data-id="21" src="x"></span><br></div>', matches), { block: 'div', textBefore: '', textAfter: '' });
  assert.equal(imageBlockText('<img data-id="21" src="x">', matches), null, 'an image outside any block');
  assert.equal(imageBlockText(service, () => false), null, 'no matching image');
});

test('split ADF evidence reports edge spaces and the trailing empty paragraph without judging them', () => {
  const asSent = splitAdfEvidence({ type: 'doc', content: [para('m The app shows: '), mediaBlock('u1'), para(' Please help.'), para()] }, 'u1');
  assert.deepEqual(asSent.blocks.map(block => block.type), ['paragraph', 'mediaSingle', 'paragraph', 'paragraph']);
  assert.equal(asSent.mediaEmbedded, true);
  assert.equal(asSent.textBeforeKeepsTrailingSpace, true);
  assert.equal(asSent.textAfterKeepsLeadingSpace, true);
  assert.equal(asSent.trailingEmptyParagraph, true);
  const trimmed = splitAdfEvidence({ type: 'doc', content: [para('m The app shows:'), mediaBlock('u1'), para('Please help.')] }, 'u1');
  assert.equal(trimmed.textBeforeKeepsTrailingSpace, false);
  assert.equal(trimmed.textAfterKeepsLeadingSpace, false);
  assert.equal(trimmed.trailingEmptyParagraph, false);
  const other = splitAdfEvidence({ type: 'doc', content: [para('[Image: x.png]'), mediaBlock('u2')] }, 'u1');
  assert.equal(other.mediaEmbedded, false, 'only the media node of the transferred copy counts');
  assert.equal(other.textBeforeKeepsTrailingSpace, null);
  assert.equal(other.textAfterKeepsLeadingSpace, null);
});

test('description fingerprint ignores URL signatures and catches lost image identity or placeholder text', () => {
  const html = '<p>m The app shows: <img src="https://x.invalid/a/21?token=1" data-id="21" alt="a.png"> Please help.</p>';
  const base = freshDescriptionFingerprint(html);
  assert.deepEqual(base.images, [{ dataId: '21', src: 'https://x.invalid/a/21', alt: 'a.png' }]);
  assert.deepEqual(freshDescriptionFingerprint(html.replace('token=1', 'token=2')), base);
  assert.notDeepEqual(freshDescriptionFingerprint(html.replace(' data-id="21"', '')), base);
  assert.notDeepEqual(freshDescriptionFingerprint(html.replace('alt="a.png"', 'alt="inline_image.sync-1.png"')), base);
  assert.match(freshDescriptionFingerprint('<p>m The app shows: [Image: a.png] Please help.</p>').text, /\[Image: a\.png\]/);
});

test('pair changes separate sync writes from timestamp evidence', () => {
  const state = { fresh: { updatedAt: 't1', description: '<p>a</p>', fingerprint: { text: 'a', images: [] }, noteIds: ['1'], attachmentIds: ['21'] },
    jira: { updated: 'j1', description: '{}', commentIds: ['5'], attachmentIds: ['31'] } };
  const touched = { ...state, fresh: { ...state.fresh, updatedAt: 't2', description: '<div>a</div>' }, jira: { ...state.jira, updated: 'j2' } };
  const quiet = pairChanges(state, touched);
  assert.equal(quiet.freshUpdatedAt, true);
  assert.equal(quiet.freshDescriptionExact, true);
  assert.deepEqual(pairWrites(quiet), [], 'timestamps and an equal description re-read are no writes');
  const written = pairChanges(state, { fresh: { ...state.fresh, fingerprint: { text: 'b', images: [] }, noteIds: ['1', '2'], attachmentIds: ['21', '22'] },
    jira: { ...state.jira, description: '{"x":1}', commentIds: ['5', '6'], attachmentIds: ['31', '32'] } });
  assert.deepEqual(written.freshNotes, ['2']);
  assert.deepEqual(pairWrites(written), ['freshDescription', 'freshNotes', 'freshAttachments', 'jiraDescription', 'jiraComments', 'jiraAttachments']);
});

test('queue rows and polling states are matched to the pair and to cycles that started after the transfer', () => {
  const pair = { jiraKey: 'T-9', freshId: 15, integrationId: 'rule' };
  const jobs = [{ id: 'a', entity: 'T-9 rule JIRA_TO_FRESH' }, { id: 'b', entity: '#15 rule FRESH_TO_JIRA' }, { id: 'c', entity: '#15 other FRESH_TO_JIRA' },
    { id: 'd', entity: 'T-90 rule' }, { id: 'e', entity: '#150 rule' }, { id: 'f' }];
  assert.deepEqual(pairJobs(jobs, pair).map(job => job.id), ['a', 'b']);
  const since = Date.parse('2026-12-01T10:00:00Z');
  const state = (direction, cursor, lastCompletedAt = cursor) => ({ integrationId: 'rule', direction, cursor, lastCompletedAt });
  const after = '2026-12-01T10:00:05Z';
  assert.equal(pollingCycleSince([state('JIRA_TO_FRESH', after), state('FRESH_TO_JIRA', after)], 'rule', since), true);
  assert.equal(pollingCycleSince([state('JIRA_TO_FRESH', after), state('FRESH_TO_JIRA', '2026-12-01T09:59:50Z', after)], 'rule', since), false,
    'a cycle that started before the transfer and completed after it does not count');
  assert.equal(pollingCycleSince([state('JIRA_TO_FRESH', after)], 'rule', since), false, 'both directions');
  assert.equal(pollingCycleSince([{ ...state('JIRA_TO_FRESH', after), integrationId: 'other' }, state('FRESH_TO_JIRA', after)], 'rule', since), false);
});

test('a Jira edit next to the image changes only the text after the transferred media node', () => {
  const doc = { type: 'doc', content: [para('Before '), mediaBlock('u1'), para(' Please help.'), para()] };
  const edited = editTextAfterImage(doc, 'u1', ' Edited in Jira.');
  assert.equal(edited.content[2].content[0].text, ' Please help. Edited in Jira.');
  assert.equal(doc.content[2].content[0].text, ' Please help.', 'the original is not changed');
  assert.deepEqual(edited.content.filter((_, index) => index !== 2), doc.content.filter((_, index) => index !== 2));
  assert.equal(editTextAfterImage({ type: 'doc', content: [para('Before '), mediaBlock('u1')] }, 'u1', 'x'), null);
  assert.equal(editTextAfterImage(doc, 'u2', 'x'), null);
});

/** `updatedAt` as GET /api/queue returns it: SQLite CURRENT_TIMESTAMP text, UTC without a zone. */
const sqliteTime = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

/**
 * Fake providers and Hub API for imageNextToTextScenario: creation from Freshworks splits the block like the Hub does.
 * `priorJobs` are in the queue from the start; `pollWrites`, `pollSplits` and `pollJobs` (rows, or a function returning
 * them) are what one polling cycle does, once, at `cycleAt`: on the first polling status read (`polling`), while the
 * runner checks the transfer (`transfer`), or right after the creation job, before the runner saw it complete
 * (`creation`); `runs` holds the log run of a job by its id. The creation is the COMPLETED MANUAL_SYNC `creation-1`.
 */
function nextToTextWorld({ platform = 'freshservice', restructure, resyncDirection = 'JIRA_TO_FRESH', resyncRewrites = false, pollWrites = false,
  pollSplits = false, priorJobs = [], pollJobs = [], cycleAt = 'polling', runs = {}, editKeepsImage = true, editKeepsTag = true } = {}) {
  const marker = `fixture ${imageNextToTextCheck}`;
  const bytes = mediaFixtureBytes(png, marker);
  const block = platform === 'freshdesk' ? 'div' : 'p';
  const calls = [], updates = [], manuals = [], tracked = [], records = [], links = [];
  const ticket = { id: 15, description: `<${block}>${marker}</${block}>`, updated_at: 't1',
    attachments: [{ id: 21, name: `fixture-${imageNextToTextCheck}.png`, size: bytes.length }] };
  const notes = [];
  const issue = { key: 'T-9', fields: { attachment: [], updated: 'j1' } };
  const jobs = [...priorJobs];
  const placeholder = html => html.replace(/<img[^>]*>/, '[Image: inline_image.sync-1.png]');
  let linked = false, cycled = false;
  const cycle = at => {
    if (at !== cycleAt || cycled) return;
    cycled = true;
    if (pollWrites) ticket.description = placeholder(ticket.description);
    // Text and tag kept, block split: what a Jira → Freshworks description write leaves once the tag is restored.
    if (pollSplits) Object.assign(ticket, { updated_at: 't2', description: ticket.description.replace(/ (<img[^>]*>) /, ` </${block}><${block}>$1</${block}><${block}> `) });
    jobs.push(...(typeof pollJobs === 'function' ? pollJobs() : pollJobs));
  };
  const api = async (method, endpoint) => {
    calls.push(`${method} ${endpoint.split('?')[0]}`);
    const url = new URL(endpoint, 'http://hub.invalid');
    if (url.pathname === '/settings/maintenance') return { paused: false };
    if (url.pathname === '/polling/status') {
      cycle('polling');
      const cursor = new Date(Date.now() + 1000).toISOString();
      return { states: ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'].map(direction => ({ integrationId: 'rule', direction, cursor, lastCompletedAt: cursor })) };
    }
    if (url.pathname === '/queue') {
      const rows = jobs.filter(job => job.status === url.searchParams.get('status'));
      return { jobs: rows, total: rows.length };
    }
    if (method === 'POST' && url.pathname === '/integrations/rule/resync') {
      jobs.push({ id: 'old', type: 'RESYNC_LINK', status: 'COMPLETED', entity: 'T-1 rule' });
      jobs.push({ id: 'job-1', type: 'RESYNC_LINK', status: 'COMPLETED', entity: 'T-9 rule' });
      jobs.push({ id: 'job-2', type: 'RESYNC_LINK', status: 'PENDING', entity: 'T-2 rule' }, { id: 'job-3', type: 'RESYNC_LINK', status: 'PENDING', entity: 'X-1 other' });
      if (resyncRewrites) ticket.description = placeholder(ticket.description);
      return { success: true, total: 4, queued: 4, alreadyQueued: 0 };
    }
    if (url.pathname === '/queue/jobs/job-1') return { job: { id: 'job-1', status: 'COMPLETED' } };
    if (url.pathname === '/logs/runs') {
      const runId = url.searchParams.get('runId');
      if (runId !== 'job-1') return { runs: runs[runId] ? [runs[runId]] : [] };
      return { runs: [{ direction: resyncDirection, status: 'SUCCESS',
        entries: [{ action: 'UPDATE_TICKET', payload: { updatedFields: resyncRewrites ? ['subject', 'description'] : ['subject', 'status'] } }] }] };
    }
    throw new Error(`Unexpected ${method} ${endpoint}`);
  };
  const run = flags => imageNextToTextScenario({
    jira: {
      getIssue: async () => structuredClone(issue), getComments: async () => [], downloadAttachment: async () => bytes,
      getAttachmentMediaId: async () => { cycle('transfer'); return 'media-1'; },
      updateIssue: async (_key, fields) => { Object.assign(issue.fields, fields); issue.fields.updated = 'j2'; }
    },
    fresh: {
      client: { post: async () => ({ data: { ticket: { id: 15 } } }) },
      getTicket: async () => structuredClone(ticket), getConversations: async () => structuredClone(notes),
      getAttachmentPageUrl: id => `https://example.invalid/helpdesk/attachments/${id}`,
      updateTicket: async (_id, fields) => {
        updates.push(fields);
        if (fields.description) ticket.description = restructure ? restructure(fields.description) : fields.description;
        if (fields.tags) ticket.tags = fields.tags;
      }
    },
    freshPlatform: platform, rule: {}, integrationId: 'rule', requesterId: 1, prefix: 'fixture', png, mediaGates: { freshTag: 'escalate' },
    manual: async body => {
      manuals.push(body);
      if (body.freshTicketId && !linked) {
        assert.deepEqual(ticket.tags, ['escalate'], 'the creation tag follows the staged description');
        linked = true;
        issue.fields.attachment.push({ id: '31', size: bytes.length, content: 'jira-file' });
        issue.fields.description = { type: 'doc', version: 1, content: [para(`${marker} The app shows: `), mediaBlock('media-1'), para(' Please help.'),
          ...(block === 'p' ? [para()] : [])] };
        notes.push({ id: 1, body: 'pairing note' });
        jobs.push({ id: 'creation-1', type: 'MANUAL_SYNC', status: 'COMPLETED', entity: '#15 rule', updatedAt: sqliteTime(Date.now()) });
        cycle('creation');
        return 'creation-1';
      }
      if (body.jiraKey) {
        // Without the original tag: the image embedded again by its page URL, with the Jira filename as alt and no data-id.
        const reembedded = `<p>${marker} The app shows: </p><p><img src="https://example.invalid/helpdesk/attachments/21" alt="inline_image.sync-1.png"></p>` +
          '<p> Please help. Edited in Jira.</p>';
        ticket.description = !editKeepsImage ? `<${block}>${marker} The app shows: [Image: inline_image.sync-1.png] Please help. Edited in Jira.</${block}>`
          : editKeepsTag ? ticket.description.replace(' Please help.', ' Please help. Edited in Jira.') : reembedded;
      }
    },
    findLink: async () => linked ? { id: 'link-1', jiraIssueKey: 'T-9', freshTicketId: 15 } : null,
    record: (...entry) => records.push(entry), recordLink: link => links.push(link), trackJob: job => tracked.push(job),
    api, adfToText: doc => JSON.stringify(doc ?? ''), checkAbort() {}, pause: async () => {}, save() {}, ...flags
  });
  return { run, calls, updates, manuals, tracked, records, links, ticket };
}

test('image next to text: staged before the tag, Jira storage recorded, ordinary polling quiet, no resync unless requested', async () => {
  const w = nextToTextWorld();
  const result = await w.run();
  assert.equal(result.code, undefined, JSON.stringify(result));
  assert.equal(result.status, undefined);
  assert.equal(result.phase, 'verified');
  assert.equal(w.updates.length, 2);
  assert.equal(w.updates[0].description, `<p>fixture ${imageNextToTextCheck} The app shows: <img src="https://example.invalid/helpdesk/attachments/21" data-id="21" alt="fixture-${imageNextToTextCheck}.png"> Please help.</p>`);
  assert.deepEqual(w.updates[1], { tags: ['escalate'] });
  assert.deepEqual(result.source, { block: 'p', textBefore: `fixture ${imageNextToTextCheck} The app shows: `, textAfter: ' Please help.' });
  assert.equal(result.jiraAdf.mediaEmbedded, true);
  assert.equal(result.jiraAdf.textBeforeKeepsTrailingSpace, true);
  assert.equal(result.jiraAdf.textAfterKeepsLeadingSpace, true);
  assert.equal(result.jiraAdf.trailingEmptyParagraph, true);
  assert.deepEqual(result.steps.map(step => [step.step, step.status ?? 'ran']), [['ordinary_polling', 'ran'], ['forced_resync', 'not_requested'], ['jira_edit', 'not_requested']]);
  assert.deepEqual(result.steps[0].writes, []);
  assert.ok(!w.calls.some(call => call.includes('/resync')), 'the whole-rule resync is opt-in');
  assert.deepEqual(w.records, [['fresh', 15], ['jira', 'T-9']]);
  assert.deepEqual(w.links.map(link => link.id), ['link-1']);
  assert.deepEqual(w.manuals, [{ freshTicketId: 15 }]);
});

test('image next to text on Freshdesk uses a div block', async () => {
  const w = nextToTextWorld({ platform: 'freshdesk' });
  const result = await w.run();
  assert.equal(result.code, undefined, JSON.stringify(result));
  assert.match(w.updates[0].description, /^<div>.*<img [^>]*> Please help\.<\/div>$/);
  assert.equal(result.source.block, 'div');
  assert.equal(result.jiraAdf.trailingEmptyParagraph, false);
});

test('image next to text: a provider that moves the image into a block of its own is unsupported and is never tagged', async () => {
  const w = nextToTextWorld({ restructure: html => html.replace(/ (<img[^>]*>) /, '</p><p>$1</p><p>') });
  const result = await w.run();
  assert.equal(result.status, 'skipped');
  assert.equal(result.code, 'MEDIA_SOURCE_SHAPE_MISSING');
  assert.equal(w.updates.length, 1, 'no creation tag');
  assert.deepEqual(w.manuals, []);
});

test('image next to text: an ordinary polling cycle that rewrites the description fails before any resync', async () => {
  const w = nextToTextWorld({ pollWrites: true });
  const result = await w.run({ resyncWholeRule: true });
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'POLL_NOT_QUIET');
  assert.deepEqual(result.steps.at(-1).writes, ['freshDescription']);
  assert.ok(!w.calls.some(call => call.includes('/resync')));
});

test('image next to text: a description write that only splits the block during polling fails, found in the job log', async () => {
  for (const platform of ['freshservice', 'freshdesk']) {
    const w = nextToTextWorld({ platform, pollSplits: true,
      pollJobs: () => [{ id: 'poll-1', type: 'POLL_SYNC', status: 'COMPLETED', entity: 'T-9 rule JIRA_TO_FRESH', updatedAt: sqliteTime(Date.now()) }],
      runs: { 'poll-1': { direction: 'JIRA_TO_FRESH', status: 'SUCCESS',
        entries: [{ action: 'UPDATE_TICKET', status: 'SUCCESS', payload: { remoteWrite: true, updatedFields: ['description'] } }] } } });
    const result = await w.run({ resyncWholeRule: true });
    const step = result.steps.find(entry => entry.step === 'ordinary_polling');
    assert.deepEqual(step.writes, [], 'text and image identity are unchanged, so only the log shows the write');
    assert.equal(step.changes.freshDescriptionExact, true);
    assert.equal(result.status, 'failed', platform);
    assert.equal(result.code, 'POLL_NOT_QUIET', platform);
    assert.deepEqual(step.runs, [{ jobId: 'poll-1', type: 'POLL_SYNC', direction: 'JIRA_TO_FRESH', updatedFields: ['description'] }]);
    assert.ok(!w.calls.some(call => call.includes('/resync')));
  }
});

test('image next to text: a quiet polling cycle passes; only the pair\'s jobs are read and only a description write counts', async () => {
  const w = nextToTextWorld({
    pollJobs: () => [
      { id: 'poll-1', type: 'POLL_SYNC', status: 'COMPLETED', entity: 'T-9 rule JIRA_TO_FRESH', updatedAt: sqliteTime(Date.now()) },
      { id: 'poll-2', type: 'POLL_SYNC', status: 'COMPLETED', entity: '#15 rule FRESH_TO_JIRA', updatedAt: sqliteTime(Date.now()) },
      { id: 'other-1', type: 'POLL_SYNC', status: 'COMPLETED', entity: 'T-2 rule JIRA_TO_FRESH', updatedAt: sqliteTime(Date.now()) }
    ],
    runs: {
      'poll-1': { direction: 'JIRA_TO_FRESH', entries: [{ action: 'UPDATE_TICKET', status: 'SKIPPED', payload: { remoteWrite: false, updatedFields: [] } }] },
      // A field the provider changed on its own (a Jira automation, say) is evidence, not an echo of the description.
      'poll-2': { direction: 'FRESH_TO_JIRA', entries: [{ action: 'UPDATE_ISSUE', status: 'SUCCESS', payload: { remoteWrite: true, updatedFields: ['status'] } }] },
      'other-1': { direction: 'JIRA_TO_FRESH', entries: [{ action: 'UPDATE_TICKET', status: 'SUCCESS', payload: { remoteWrite: true, updatedFields: ['description'] } }] }
    } });
  const result = await w.run();
  assert.equal(result.code, undefined, JSON.stringify(result));
  assert.equal(result.phase, 'verified');
  const step = result.steps.find(entry => entry.step === 'ordinary_polling');
  assert.deepEqual(step.runs, [
    { jobId: 'poll-1', type: 'POLL_SYNC', direction: 'JIRA_TO_FRESH', updatedFields: [] },
    { jobId: 'poll-2', type: 'POLL_SYNC', direction: 'FRESH_TO_JIRA', updatedFields: ['status'] }
  ]);
  assert.equal(w.calls.filter(call => call === 'GET /logs/runs').length, 2, 'the other pair\'s run is not read');
});

test('image next to text: a pair job that failed during the polling cycle fails the check on a host east of UTC', async t => {
  // GET /api/queue returns SQLite CURRENT_TIMESTAMP text: UTC, whole seconds, no zone. Read as local time on a
  // UTC+1 host it is an hour early, and a job that failed in the step's first second is earlier than its start.
  const zone = process.env.TZ;
  process.env.TZ = 'Europe/Copenhagen';
  t.after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-01T10:00:00.700Z') });
  const pairJob = (id, updatedAt) => ({ id, type: 'POLL_SYNC', status: 'FAILED', entity: '#15 rule FRESH_TO_JIRA', updatedAt });
  const w = nextToTextWorld({
    // Failed before the step: an earlier second, and the step's own second but already listed before it started.
    priorJobs: [pairJob('before-1', '2026-12-01 09:59:59'), pairJob('before-2', '2026-12-01 10:00:00')],
    pollJobs: [pairJob('poll-1', '2026-12-01 10:00:00'), pairJob('poll-2', '2026-12-01 10:00:05')]
  });
  const result = await w.run();
  assert.equal(result.status, 'failed', JSON.stringify(result));
  assert.equal(result.code, 'POLL_JOB_FAILED');
  assert.equal(result.phase, 'ordinary_polling');
  assert.deepEqual(result.steps.at(-1).failedJobs.sort(), ['poll-1', 'poll-2']);
});

test('image next to text: a pair job that finished before the polling step started still counts, the creation job does not', async () => {
  // A poll of the record queued during the creation waits for it and runs right after it, before the runner sees the
  // creation complete; a poll that waited for the record's lock can finish while the runner checks the transfer.
  const echo = () => [{ id: 'poll-1', type: 'POLL_SYNC', status: 'COMPLETED', entity: 'T-9 rule JIRA_TO_FRESH', updatedAt: sqliteTime(Date.now()) }];
  const runs = { 'poll-1': { direction: 'JIRA_TO_FRESH', entries: [{ action: 'UPDATE_TICKET', status: 'SUCCESS', payload: { remoteWrite: true, updatedFields: ['description'] } }] } };
  for (const platform of ['freshservice', 'freshdesk']) {
    for (const cycleAt of ['creation', 'transfer']) {
      const w = nextToTextWorld({ platform, cycleAt, pollSplits: true, pollJobs: echo, runs });
      const result = await w.run();
      assert.equal(result.code, 'POLL_NOT_QUIET', `${platform} ${cycleAt}: ${JSON.stringify(result)}`);
      const step = result.steps.find(entry => entry.step === 'ordinary_polling');
      assert.deepEqual(step.runs, [{ jobId: 'poll-1', type: 'POLL_SYNC', direction: 'JIRA_TO_FRESH', updatedFields: ['description'] }]);
    }
  }
});

test('image next to text: a pair job that failed while the runner checked the transfer fails the check', async () => {
  const w = nextToTextWorld({ cycleAt: 'transfer',
    pollJobs: () => [{ id: 'poll-1', type: 'POLL_SYNC', status: 'FAILED', entity: '#15 rule FRESH_TO_JIRA', updatedAt: sqliteTime(Date.now()) }] });
  const result = await w.run();
  assert.equal(result.code, 'POLL_JOB_FAILED', JSON.stringify(result));
  assert.deepEqual(result.steps.at(-1).failedJobs, ['poll-1']);
});

test('image next to text: the polling step compares the pair with how the creation left it', async () => {
  // Written while the runner checks the transfer, with no job row in this queue: only the comparison can see it.
  const w = nextToTextWorld({ cycleAt: 'transfer', pollWrites: true });
  const result = await w.run();
  assert.equal(result.code, 'POLL_NOT_QUIET', JSON.stringify(result));
  assert.deepEqual(result.steps.at(-1).writes, ['freshDescription']);
});

test('image next to text: the requested forced resync is tracked as a job and passes only when nothing is written', async () => {
  const quiet = nextToTextWorld();
  const result = await quiet.run({ resyncWholeRule: true });
  assert.equal(result.code, undefined, JSON.stringify(result));
  assert.equal(quiet.calls.filter(call => call === 'POST /integrations/rule/resync').length, 1);
  assert.deepEqual(quiet.tracked, [{ id: 'job-1', status: 'COMPLETED' }], 'only the job of this pair, not an older one');
  const step = result.steps.find(entry => entry.step === 'forced_resync');
  assert.equal(step.direction, 'JIRA_TO_FRESH');
  assert.equal(step.links, 4);
  assert.deepEqual(step.updatedFields, ['subject', 'status']);
  assert.deepEqual(step.writes, []);
  assert.equal(step.ruleResyncStillActive, 1, 'other links of the rule may still be resyncing; counted, not awaited');

  const rewritten = await nextToTextWorld({ resyncRewrites: true }).run({ resyncWholeRule: true });
  assert.equal(rewritten.status, 'failed');
  assert.equal(rewritten.code, 'FORCED_RESYNC_NOT_QUIET');
  assert.deepEqual(rewritten.steps.find(entry => entry.step === 'forced_resync').writes, ['freshDescription']);
});

test('image next to text: a forced resync that LAST_WINS sends from Freshworks does not count as verified', async () => {
  const result = await nextToTextWorld({ resyncDirection: 'FRESH_TO_JIRA' }).run({ resyncWholeRule: true });
  assert.equal(result.status, 'skipped');
  assert.equal(result.code, 'RESYNC_NOT_FROM_JIRA');
});

test('image next to text: a Jira edit next to the image must reach Freshworks with the original image', async () => {
  const kept = nextToTextWorld();
  const result = await kept.run({ editNextToImage: true });
  assert.equal(result.code, undefined, JSON.stringify(result));
  const step = result.steps.find(entry => entry.step === 'jira_edit');
  assert.equal(step.written, true);
  assert.equal(step.imageKept, true);
  assert.equal(step.tagKept, true);
  assert.equal(step.dataIdKept, true);
  assert.deepEqual(kept.manuals.at(-1), { jiraKey: 'T-9' });

  const lost = await nextToTextWorld({ editKeepsImage: false }).run({ editNextToImage: true });
  assert.equal(lost.status, 'failed');
  assert.equal(lost.code, 'JIRA_EDIT_LOST_IMAGE');

  // The image is still there, but not as the tag Freshworks held: what the write did before JFSHD-105 restored the tag.
  const changed = await nextToTextWorld({ editKeepsTag: false }).run({ editNextToImage: true });
  assert.equal(changed.status, 'failed');
  assert.equal(changed.code, 'JIRA_EDIT_TAG_CHANGED');
  const changedStep = changed.steps.find(entry => entry.step === 'jira_edit');
  assert.equal(changedStep.imageKept, true);
  assert.equal(changedStep.tagKept, false);
  assert.equal(changedStep.dataIdKept, false);
});

test('cleanup deletes a scenario link only after both of its records were deleted', async () => {
  const cleanup = { 'jira:T-9': 'deleted', 'fresh:15': 'deleted', 'jira:T-10': 'deleted', 'fresh:16': { status: 'failed' } };
  const deleted = [];
  await deleteScenarioLinks([{ id: 'a', jiraIssueKey: 'T-9', freshTicketId: 15 }, { id: 'b', jiraIssueKey: 'T-10', freshTicketId: 16 }], cleanup,
    async id => { deleted.push(id); return 'deleted'; });
  assert.deepEqual(deleted, ['a']);
  assert.equal(cleanup['link:a'], 'deleted');
  assert.equal(cleanup['link:b'], undefined, 'a record that still exists keeps its link');
});
