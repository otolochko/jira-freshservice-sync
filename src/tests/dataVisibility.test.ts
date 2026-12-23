import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import vm from 'node:vm';
import { Parser } from 'htmlparser2';
import { AppDatabase } from '../db/database.js';
import { adfToText, textToAdf } from '../services/jira/adfHelper.js';
import { syncJiraDescriptionImagesToFresh, jiraDescriptionDoc } from '../services/sync/descriptionImageSync.js';
import { mapCustomFieldsJiraToFresh } from '../services/sync/fieldMappers.js';
import { findPreferredFieldMapping } from '../services/sync/fieldMapping.js';
import { buildFreshToJiraCreateInput, resolveFreshToJiraValues } from '../services/sync/ruleMapping.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import type { FieldMapping, IntegrationRule } from '../types/index.js';
import { saveConnectedIntegration } from './helpers/connections.js';
import { dashboardHtml, loadWebModule, plain } from './helpers/dashboardHarness.js';

// The data visibility report (JFSHD-184, src/web/dataVisibility.ts) against what a sync really writes, so the report
// cannot drift from the engine: the comment and attachment passes run with the engine's own gating (syncJiraResources,
// syncFreshResources) over stub clients, one sample item at a time, for every combination of the options that decide
// them. The report module is browser code, so it runs from its bundle (loadWebModule).

type State = 'OFF' | 'ALLOWED' | 'DEPENDS' | 'SERVICE' | 'NONE';
interface Cell { state: State; detail: string; audience: string; settings: string[] }
interface Row { id: string; group: string; label: string; jiraToFresh: Cell; freshToJira: Cell }

const report = loadWebModule('src/web/dataVisibility.ts', vm.createContext({}));
const rowsOf = (rule: object, context: { projectType?: string; platform?: string } = {}): Row[] => plain(report.buildDataVisibility(rule, context));
const rowOf = (rows: Row[], id: string): Row => rows.find(row => row.id === id)!;

const OPTIONS = ['syncComments', 'syncInternalNotes', 'syncInlineImages', 'syncAttachments', 'syncOnlyPublicAttachments'] as const;

/** Every combination of the boolean options and of the choice for unflagged Jira comments. */
const COMBINATIONS: Array<Partial<IntegrationRule>> = Array.from({ length: 2 ** OPTIONS.length }, (_, bits) =>
  Object.fromEntries(OPTIONS.map((option, i) => [option, Boolean(bits & (1 << i))])))
  .flatMap(options => (['INTERNAL', 'PUBLIC'] as const).map(jiraUnflaggedCommentVisibility => ({ ...options, jiraUnflaggedCommentVisibility })));

const RULE: IntegrationRule = {
  id: 'rule', name: 'Rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
  statusMappings: [], priorityMappings: [], fieldMappings: [], userSync: { autoMapByEmail: false, userMappings: [] },
  issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false }, syncComments: true, syncInternalNotes: true,
  syncAttachments: true, syncInlineImages: true, syncOnlyPublicAttachments: false, pairingCommentEnabled: true,
  jiraUnflaggedCommentVisibility: 'INTERNAL', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};

const describeOptions = (rule: Partial<IntegrationRule>) =>
  OPTIONS.filter(option => rule[option]).join(' ') + ` unflagged=${rule.jiraUnflaggedCommentVisibility}`;

// --- The engine over stub clients ----------------------------------------------------

/** What one run wrote to the other side: a comment or note, or a file on its own, with its private flag. */
interface Write { private: boolean | null; text: string; files: string[] }

/** One database for a whole test; every run has its own link, so nothing an earlier run recorded is skipped. */
function harness(t: TestContext) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const ids = saveConnectedIntegration(db, RULE);
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  let runs = 0;
  const newLink = () => {
    const n = ++runs;
    db.saveSyncLink({ id: `link-${n}`, integrationId: RULE.id, jiraIssueId: String(n), jiraIssueKey: `P-${n}`, freshTicketId: n, lastSyncedAt: new Date().toISOString() });
    return { id: `link-${n}`, key: `P-${n}`, ticketId: n };
  };
  return { db, engine, ids, newLink };
}

type Harness = ReturnType<typeof harness>;

const jiraFile = (id: string, filename: string) => ({ id, filename, size: 5, content: `https://jira.invalid/${id}` });
const media = (id: string, filename: string, block = 'mediaSingle') => ({ type: block, content: [{ type: 'media', attrs: { id, alt: filename, type: 'file' } }] });
/** How Jira holds a file that is not an image in a comment or description. */
const attachedFile = (id: string, filename: string) => media(id, filename, 'mediaGroup');

const PUBLIC_FLAG = { properties: [{ key: 'sd.public.comment', value: { internal: false } }] };
/** Every kind of Jira comment, with the report's row of its text and the row kind of what it carries. */
const JIRA_KINDS = {
  flaggedPublic: { extra: PUBLIC_FLAG, row: 'publicComment' },
  unflagged: { extra: {}, row: 'unflaggedComment' },
  restricted: { extra: { ...PUBLIC_FLAG, visibility: { type: 'role', value: 'Administrators' } }, row: 'restrictedComment' },
  internal: { extra: { properties: [{ key: 'sd.public.comment', value: { internal: true } }] }, row: 'privateNote' },
} as const;
type JiraKind = keyof typeof JIRA_KINDS;

const isInternalKind = (kind: JiraKind, rule: Partial<IntegrationRule>) =>
  kind === 'restricted' || kind === 'internal' || (kind === 'unflagged' && rule.jiraUnflaggedCommentVisibility !== 'PUBLIC');

const jiraComment = (id: string, kind: JiraKind, text: string, ...content: object[]) => ({
  id, ...JIRA_KINDS[kind].extra, author: { accountId: 'human', displayName: 'Human' },
  body: { type: 'doc', version: 1, content: [...textToAdf(text).content!, ...content] },
});

/** Runs the Jira -> Freshworks comment and attachment passes as the handler does, over an issue with these comments and files. */
async function toFresh(h: Harness, options: Partial<IntegrationRule>, comments: any[], attachments: any[]): Promise<Write[]> {
  const link = h.newLink();
  const issue = { id: String(link.ticketId), key: link.key, fields: { attachment: attachments } };
  const writes: Write[] = [];
  const notes: any[] = [];
  let nextFile = 500;
  const stored = (files: Array<{ filename: string }>) => files.map(file => ({ id: ++nextFile, name: file.filename }));
  const jira: any = { getComments: async () => comments, getIssue: async () => issue, downloadAttachment: async () => Buffer.from('bytes'), getAttachmentMediaId: async () => undefined };
  const fresh: any = {
    getConversations: async () => notes,
    addNote: async (_: number, body: string, isPrivate: boolean, files: Array<{ filename: string }> = []) => {
      const note = { id: notes.length + 1, body, private: isPrivate, attachments: stored(files) };
      notes.push(note);
      writes.push({ private: isPrivate, text: body, files: files.map(file => file.filename) });
      return note;
    },
    updateNote: async (id: number, body: string, files?: Array<{ filename: string }>) => {
      const note = notes.find(item => item.id === id);
      note.body = body;
      if (files?.length) { note.attachments.push(...stored(files)); writes.push({ private: note.private, text: body, files: files.map(file => file.filename) }); }
      return note;
    },
    addAttachmentAsNote: async (_: number, filename: string) => {
      writes.push({ private: true, text: '', files: [filename] });
      return { conversation: { id: 900 + writes.length, attachments: stored([{ filename }]) } };
    },
    getAttachmentPageUrl: (id: number) => `https://fresh.invalid/attachments/${id}`,
  };
  const rule = { ...h.db.getIntegration(RULE.id)!, ...options };
  await h.engine.syncJiraResources(issue, link.key, link.ticketId, link.id, jira, fresh, rule, 'POLLING', { allowDescriptionImageSync: false });
  return writes;
}

/** Runs the Freshworks -> Jira comment and attachment passes as the handler does, over a ticket with these conversations and files. */
async function toJira(h: Harness, options: Partial<IntegrationRule>, conversations: any[], ticketFiles: any[]): Promise<Write[]> {
  const link = h.newLink();
  const writes: Write[] = [];
  const jira: any = {
    getComments: async () => [],
    getIssue: async () => ({ id: String(link.ticketId), key: link.key, fields: { attachment: [] } }),
    getAttachmentMediaId: async () => undefined,
    addAttachment: async (_: string, filename: string) => { writes.push({ private: null, text: '', files: [filename] }); return [{ id: String(700 + writes.length), filename }]; },
    addComment: async (_: string, body: any, isPrivate: boolean) => { writes.push({ private: isPrivate, text: adfToText(body), files: [] }); return { id: `c${writes.length}` }; },
  };
  const fresh: any = { getConversations: async () => conversations, downloadAttachment: async (url: string) => Buffer.from(url) };
  const rule = { ...h.db.getIntegration(RULE.id)!, ...options };
  await h.engine.syncFreshResources({ id: link.ticketId, attachments: ticketFiles }, link.key, link.id, jira, fresh, rule, 'POLLING');
  return writes;
}

/** The writes that carry a file; a Jira upload keeps the source name inside its recovery name. */
const carrying = (writes: Write[], name: string) => writes.filter(write => write.files.some(file => file.includes(name.replace(/\.\w+$/, ''))));

// --- Parity: Jira -> Freshworks ------------------------------------------------------

test('Jira → Freshworks: each comment is written, and with which visibility, as its row says', async t => {
  const h = harness(t);
  for (const options of COMBINATIONS) {
    const rows = rowsOf({ ...RULE, ...options });
    for (const kind of Object.keys(JIRA_KINDS) as JiraKind[]) {
      const cell = rowOf(rows, JIRA_KINDS[kind].row).jiraToFresh;
      const label = `${kind}: ${describeOptions(options)}`;
      const writes = await toFresh(h, options, [jiraComment('c1', kind, 'hello comment')], []);
      if (cell.state === 'OFF') { assert.deepEqual(writes, [], label); continue; }
      assert.equal(cell.state, 'ALLOWED', label);
      assert.equal(writes.length, 1, label);
      assert.ok(writes[0].text.includes('hello comment'), label);
      assert.match(cell.detail, writes[0].private ? /private note/ : /public note/, label);
      // The unflagged choice and the switches never publish what Jira restricts or marks internal.
      assert.equal(writes[0].private, isInternalKind(kind, options), label);
    }
  }
});

/** The row of the images or files of a comment: a restricted or unflagged one has no row of its own. */
const contentRow = (kind: JiraKind, what: 'Image' | 'File', rule: Partial<IntegrationRule>) => (isInternalKind(kind, rule) ? 'private' : 'public') + what;

/** The cell has to say on which side the kinds of comment without a row of their own are. */
function assertNamesKinds(cell: Cell, options: Partial<IntegrationRule>, internal: boolean, label: string): void {
  const unflaggedPublic = options.jiraUnflaggedCommentVisibility === 'PUBLIC';
  assert.match(cell.detail, internal ? (unflaggedPublic ? /Restricted comments count as internal here\./ : /Restricted comments and comments without a visibility flag count as internal here\./)
    : unflaggedPublic ? /Comments without a visibility flag count as public here\./ : /Comments without a visibility flag count as internal, not as public\./, label);
  assert.ok(cell.settings.includes('jiraUnflaggedCommentVisibility'), label);
}

test('Jira → Freshworks: the images of every kind of comment travel as their rows say', async t => {
  const h = harness(t);
  for (const options of COMBINATIONS) {
    const rows = rowsOf({ ...RULE, ...options });
    for (const kind of Object.keys(JIRA_KINDS) as JiraKind[]) {
      const rowId = contentRow(kind, 'Image', options);
      const cell = rowOf(rows, rowId).jiraToFresh;
      const label = `${kind} in ${rowId}: ${describeOptions(options)}`;
      const writes = carrying(await toFresh(h, options, [jiraComment('c1', kind, 'see', media('101', 'picture.png'))], [jiraFile('101', 'picture.png')]), 'picture.png');
      if (cell.state === 'OFF') { assert.deepEqual(writes, [], label); continue; }
      assertNamesKinds(cell, options, rowId === 'privateImage', label);
      if (cell.state === 'DEPENDS') { assertHeldBack(cell, writes, label); continue; }
      assert.equal(cell.state, 'ALLOWED', label);
      assert.equal(writes.length, 1, label);
      assert.match(cell.detail, writes[0].private ? /private note/ : /public note/, label);
      assert.equal(/the requester \(/.test(cell.audience), !writes[0].private, label);
    }
  }
});

/** A file or image of an internal comment under "only public": held back, unless it is also embedded publicly. */
function assertHeldBack(cell: Cell, writes: Write[], label: string): void {
  assert.deepEqual(writes, [], label);
  assert.match(cell.detail, /(A file|An image) is held back if the Jira account of the connection can read the comment; then only one that a public comment or the description embeds too can still cross\./, label);
  assert.match(cell.audience, /^Agents who can open the ticket/, label);
}

test('a file behind an unmatched node of an internal comment crosses only when embedded publicly too, as its rows say', async t => {
  const h = harness(t);
  const unmatched = { id: '5b1c0f0e-9d0a-4c57-8a43-6f1f6f0f2b11', type: 'file' };
  const nodes = [
    ['media', { type: 'mediaGroup', content: [{ type: 'media', attrs: unmatched }] }],
    ['mediaInline', { type: 'paragraph', content: [{ type: 'mediaInline', attrs: unmatched }] }],
  ] as const;
  let checked = 0;
  for (const options of COMBINATIONS) {
    const rows = rowsOf({ ...RULE, ...options });
    for (const [rowId, file, block] of [['privateFile', 'report.pdf', 'mediaGroup'], ['privateImage', 'picture.png', 'mediaSingle']] as const) {
      if (rowOf(rows, rowId).jiraToFresh.state !== 'DEPENDS') continue;
      checked++;
      const record = rowOf(rows, 'recordFile').jiraToFresh;
      assert.equal(record.state, 'DEPENDS', describeOptions(options));
      assert.match(record.detail, /While an internal comment embeds a file that matches no attachment/, describeOptions(options));
      for (const [type, node] of nodes) {
        const label = `${type} in ${rowId}: ${describeOptions(options)}`;
        const comments = [jiraComment('c1', 'internal', 'see', node)];
        const files = [jiraFile('101', file)];
        assert.deepEqual(carrying(await toFresh(h, options, comments, files), file), [], label);
        const shown = [...comments, jiraComment('c2', 'flaggedPublic', 'shown', media('101', file, block))];
        assert.notDeepEqual(carrying(await toFresh(h, options, shown, files), file), [], label);
      }
      // The recordFile row: the same loose file, without the unmatched node.
      const plainComment = [jiraComment('c1', 'internal', 'see')];
      const loose = carrying(await toFresh(h, options, plainComment, [jiraFile('101', file)]), file);
      assert.deepEqual(loose.map(write => write.private), [true], `${rowId} without the node: ${describeOptions(options)}`);
    }
  }
  assert.ok(checked > 0);
  // Another field that fills the ticket description is public as well, and the rows have to name it.
  const mapped = rowsOf({ ...RULE, syncOnlyPublicAttachments: true, fieldMappings: [{ jiraField: 'customfield_1', freshField: 'description', direction: 'JIRA_TO_FRESH' }] });
  for (const rowId of ['recordFile', 'privateFile', 'privateImage']) {
    assert.match(rowOf(mapped, rowId).jiraToFresh.detail, /a public comment, the Jira description or a field that fills the ticket description/, rowId);
  }
});

/** Compares a file row with what was written for one file; a `DEPENDS` cell is checked by the samples that decide it. */
function assertFileCell(cell: Cell, writes: Write[], label: string): void {
  if (cell.state === 'OFF') { assert.deepEqual(writes, [], label); return; }
  assert.ok(cell.state === 'ALLOWED' || cell.state === 'DEPENDS', label);
  assert.equal(writes.length, 1, label);
  assert.match(cell.detail, writes[0].private ? /private note/ : /public note/, label);
}

test('Jira → Freshworks: a file of the issue travels as its row says, embedded in the description too', async t => {
  const h = harness(t);
  for (const options of COMBINATIONS) {
    const cell = rowOf(rowsOf({ ...RULE, ...options }), 'recordFile').jiraToFresh;
    const label = describeOptions(options);
    const loose = carrying(await toFresh(h, options, [], [jiraFile('101', 'report.pdf')]), 'report.pdf');
    // The description pass carries a file of any type and links it, whatever the file pass does.
    const embedded = await embedDescription(h, options, 'report.pdf', 'mediaGroup');
    assert.equal(/description/.test(cell.audience), embedded.length > 0, label);
    if (embedded.length) assert.match(cell.audience, /whether .* is not confirmed\.$/, label);
    if (options.syncAttachments) {
      assertFileCell(cell, loose, label);
      assert.equal(/A file embedded in the Jira description is also linked from the ticket description/.test(cell.detail), embedded.length > 0, label);
      continue;
    }
    assert.deepEqual(loose, [], label);
    assert.equal(cell.state, embedded.length ? 'DEPENDS' : 'OFF', label);
    if (embedded.length) assert.match(cell.detail, /^Only a file embedded in the Jira description is copied, in a private note\./, label);
  }
});

test('Jira → Freshworks: the files of every kind of comment travel as their rows say', async t => {
  const h = harness(t);
  for (const options of COMBINATIONS) {
    const rows = rowsOf({ ...RULE, ...options });
    for (const kind of Object.keys(JIRA_KINDS) as JiraKind[]) {
      const rowId = contentRow(kind, 'File', options);
      const label = `${kind} in ${rowId}: ${describeOptions(options)}`;
      const cell = rowOf(rows, rowId).jiraToFresh;
      const comments = [jiraComment('c1', kind, 'see', attachedFile('101', 'report.pdf'))];
      const writes = carrying(await toFresh(h, options, comments, [jiraFile('101', 'report.pdf')]), 'report.pdf');
      if (cell.state !== 'OFF') assertNamesKinds(cell, options, rowId === 'privateFile', label);
      if (rowId === 'privateFile' && cell.state === 'DEPENDS') { assertHeldBack(cell, writes, label); continue; }
      assertFileCell(cell, writes, label);
      if (rowId === 'publicFile' && options.syncAttachments && options.syncOnlyPublicAttachments) assert.match(cell.detail, /unless an internal comment (holds it back as in the row above|refers to the same file)/, label);
      // A file in a public note reaches the requester, and the row has to say so.
      if (cell.state !== 'OFF') assert.equal(/In the public note/.test(cell.audience), writes[0].private === false, label);
      if (cell.state !== 'DEPENDS') continue;
      // "Unless an internal comment refers to the same file".
      const referenced = [...comments, jiraComment('c2', 'internal', 'the same', attachedFile('101', 'report.pdf'))];
      const both = carrying(await toFresh(h, options, referenced, [jiraFile('101', 'report.pdf')]), 'report.pdf');
      // The internal comment's own note is private; the file pass itself holds the file back.
      assert.deepEqual(both.filter(write => !write.text.includes('see') && !write.text.includes('the same')), [], label);
    }
  }
});

// --- Parity: Freshworks -> Jira ------------------------------------------------------

const conversation = (isPrivate: boolean, body: string, attachments: any[] = []) =>
  ({ id: 1, private: isPrivate, user_id: 5, body: `<p>${body}</p>`, body_text: body.replace(/<[^>]*>/g, ''), attachments });
const freshFile = (id: number, name: string) => ({ id, name, size: 5, attachment_url: `https://fresh.invalid/${id}` });
const freshImage = '<img src="https://fresh.invalid/11" data-id="11" alt="picture.png">';

test('Freshworks → Jira: conversations, their files and ticket files are written as their rows say', async t => {
  const h = harness(t);
  for (const options of COMBINATIONS) {
    const rows = rowsOf({ ...RULE, ...options });
    for (const [isPrivate, textRow, fileRow] of [[false, 'publicComment', 'publicFile'], [true, 'privateNote', 'privateFile']] as const) {
      const label = `${textRow}: ${describeOptions(options)}`;
      const writes = await toJira(h, options, [conversation(isPrivate, 'hello comment', [freshFile(10, 'report.pdf')])], []);
      const text = rowOf(rows, textRow).freshToJira;
      const comments = writes.filter(write => write.text.includes('hello comment'));
      if (text.state === 'OFF') assert.deepEqual(comments, [], label);
      else {
        assert.equal(text.state, 'ALLOWED', label);
        assert.equal(comments.length, 1, label);
        assert.match(text.detail, comments[0].private ? /an internal comment/ : /not marked internal/, label);
        assert.equal(comments[0].private, isPrivate, label);
      }
      const file = rowOf(rows, fileRow).freshToJira;
      assert.ok(file.state === 'OFF' || file.state === 'ALLOWED', label);
      assert.equal(carrying(writes, 'report.pdf').length, file.state === 'OFF' ? 0 : 1, `${fileRow}: ${describeOptions(options)}`);
    }
    const record = rowOf(rows, 'recordFile').freshToJira;
    const writes = await toJira(h, options, [], [freshFile(20, 'ticket.pdf')]);
    assert.equal(carrying(writes, 'ticket.pdf').length, record.state === 'OFF' ? 0 : 1, `recordFile: ${describeOptions(options)}`);
  }
});

test('Freshworks → Jira: the images of public and private conversations travel as their rows say', async t => {
  const h = harness(t);
  for (const options of COMBINATIONS) {
    const rows = rowsOf({ ...RULE, ...options });
    for (const [isPrivate, rowId] of [[false, 'publicImage'], [true, 'privateImage']] as const) {
      const cell = rowOf(rows, rowId).freshToJira;
      const label = `${rowId} ${cell.state}: ${describeOptions(options)}`;
      assert.ok(cell.state === 'OFF' || cell.state === 'DEPENDS', label);
      // Stored in Freshworks and also listed as a file of the conversation: "depends" means it can cross.
      const listed = await toJira(h, options, [conversation(isPrivate, `see ${freshImage}`, [freshFile(11, 'picture.png')])], []);
      // Only embedded, with provider metadata no file pass reads.
      const embedded = await toJira(h, options, [conversation(isPrivate, `see ${freshImage}`)], []);
      const uploads = (writes: Write[]) => writes.filter(write => write.files.length).length;
      assert.equal(uploads(listed) > 0, cell.state === 'DEPENDS', label);
      if (cell.state === 'OFF') assert.equal(uploads(embedded), 0, label);
    }
  }
});

// --- Description ---------------------------------------------------------------------

const map = (jiraField: string, freshField: string, extra: Partial<FieldMapping> = {}): FieldMapping =>
  ({ jiraField, freshField, direction: 'BIDIRECTIONAL', syncOnCreate: true, syncOnUpdate: true, ...extra });

const MAPPINGS: Array<[name: string, mappings: FieldMapping[]]> = [
  ['no mapping', []],
  ['the default pair', [map('description', 'description')]],
  ['Jira → Freshworks only', [map('description', 'description', { direction: 'JIRA_TO_FRESH' })]],
  ['Freshworks → Jira only', [map('description', 'description', { direction: 'FRESH_TO_JIRA' })]],
  ['not on create', [map('description', 'description', { syncOnCreate: false })]],
  ['not on update', [map('description', 'description', { syncOnUpdate: false })]],
  ['neither on create nor on update', [map('description', 'description', { syncOnCreate: false, syncOnUpdate: false })]],
  ['another Jira field', [map('customfield_1', 'description')]],
  ['into another Freshworks field', [map('description', 'cf_note')]],
  ['into another Jira field', [map('customfield_1', 'description', { direction: 'FRESH_TO_JIRA' })]],
];

/** When a cell says the description of the target is written; `elsewhere` names another field, which is no claim about it. */
function writtenWhen(cell: Cell): { create: boolean; update: boolean } {
  if (cell.state === 'OFF' || !cell.detail.startsWith('Filled from')) return { create: false, update: false };
  return { create: !cell.detail.includes('not when the record is created'), update: !cell.detail.includes('not on later changes') };
}

test('the Jira → Freshworks description is written on create and on update as its cell says, by every kind of mapping', () => {
  for (const [name, fieldMappings] of MAPPINGS) {
    const rule = { ...RULE, fieldMappings };
    const cell = rowOf(rowsOf(rule), 'description').jiraToFresh;
    const issue: any = { id: '1', key: 'P-1', fields: { description: textToAdf('text'), customfield_1: textToAdf('custom') } };
    assert.deepEqual(writtenWhen(cell), {
      create: jiraDescriptionDoc(issue, rule, true) !== undefined, update: jiraDescriptionDoc(issue, rule) !== undefined
    }, `${name}: ${cell.detail}`);
    // A mapping of the description into another field is named, and keeps the row from reading "not copied".
    if (name === 'into another Freshworks field') assert.match(cell.detail, /into cf_note\./);
  }
});

test('the Jira description of a created issue is filled from the ticket as the Freshworks → Jira cell says', async () => {
  for (const [name, fieldMappings] of MAPPINGS) {
    const rule = { ...RULE, fieldMappings };
    const cell = rowOf(rowsOf(rule), 'description').freshToJira;
    const ticket: any = { id: 1, subject: 'subject', description: 'RAW', status: 2, priority: 2, responder_id: null, custom_fields: { cf_note: 'note' } };
    const input = buildFreshToJiraCreateInput(rule, 1, 'subject', 'RAW', await resolveFreshToJiraValues(rule, ticket, true));
    assert.equal(writtenWhen(cell).create, input.description !== '', `${name}: ${cell.detail}`);
  }
});

const CREATE_ONLY = { syncOnUpdate: false };
const UPDATE_ONLY = { syncOnCreate: false };
/** Several rows for one description, and names the engine also reads the source's description by. */
const COMPETING: Array<[name: string, mappings: FieldMapping[]]> = [
  ['the default pair, then another field', [map('description', 'description'), map('customfield_1', 'description', { direction: 'JIRA_TO_FRESH' })]],
  ['another field, then the default pair', [map('customfield_1', 'description', { direction: 'JIRA_TO_FRESH' }), map('description', 'description')]],
  ['another field on create, the description on update', [map('customfield_1', 'description', CREATE_ONLY), map('description', 'description', UPDATE_ONLY)]],
  ['the description on create, another field on update', [map('description', 'description', CREATE_ONLY), map('customfield_1', 'description', UPDATE_ONLY)]],
  ['another ticket field, then the default pair', [map('description', 'cf_note', { direction: 'FRESH_TO_JIRA' }), map('description', 'description')]],
  ['another ticket field on create only', [map('description', 'cf_note', { direction: 'FRESH_TO_JIRA', ...CREATE_ONLY }), map('description', 'description', UPDATE_ONLY)]],
  ['the plain text of the ticket description', [map('description', 'description_text', { direction: 'FRESH_TO_JIRA' })]],
  ['another letter case', [map('Description', 'description', { direction: 'JIRA_TO_FRESH' })]],
];

/** Which field a cell says the description is filled from, on create and on update; undefined when it is not written. */
function sourcesIn(cell: Cell): { create?: string; update?: string } {
  const when = writtenWhen(cell);
  const first = /^Filled from (the \w+ (?:description|field \S+)) /.exec(cell.detail)?.[1];
  const later = /(?:sent|and) from (the \w+ (?:description|field \S+)) /.exec(cell.detail)?.[1];
  return { create: when.create ? first : undefined, update: when.update ? later ?? first : undefined };
}

test('each description cell names the field whose text the engine writes, on create and on update, also with several rows', async () => {
  for (const [name, fieldMappings] of [...MAPPINGS, ...COMPETING]) {
    const rule = { ...RULE, fieldMappings };
    for (const conflictResolution of ['LAST_WINS', 'JIRA_WINS', 'FRESH_WINS'] as const) {
      const rows = rowsOf({ ...rule, conflictResolution }, { platform: 'freshservice' });
      // The first row gives the text and the files (JFSHD-220), so no cell reports a split between rows.
      assert.doesNotMatch(JSON.stringify(rows), /several mapping rows/i, name);
      const row = rowOf(rows, 'description');
      const jiraSource = (isCreate: boolean): string | undefined => {
        const owner = findPreferredFieldMapping(fieldMappings, 'JIRA_TO_FRESH', isCreate, m => m.freshField === 'description');
        if (!owner) return 'the Jira description';
        const text = mapCustomFieldsJiraToFresh(rule, { description: textToAdf('OWN'), customfield_1: textToAdf('CUSTOM') } as any, isCreate).description;
        return text === undefined ? undefined : text.includes('OWN') ? 'the Jira description' : 'the Jira field customfield_1';
      };
      assert.deepEqual(sourcesIn(row.jiraToFresh), { create: jiraSource(true), update: jiraSource(false) }, `${name}, ${conflictResolution}: ${row.jiraToFresh.detail}`);

      const freshSource = async (isCreate: boolean): Promise<string | undefined> => {
        const owner = findPreferredFieldMapping(fieldMappings, 'FRESH_TO_JIRA', isCreate, m => m.jiraField === 'description');
        if (!owner) return 'the Freshservice description';
        const ticket: any = { id: 1, subject: 's', description: 'OWN', description_text: 'OWN', status: 2, priority: 2, responder_id: null, custom_fields: { cf_note: 'CUSTOM' } };
        const text = (await resolveFreshToJiraValues(rule, ticket, isCreate)).mappedCustomFields.description;
        return text === undefined ? undefined : text.includes('OWN') ? 'the Freshservice description' : 'the Freshservice field cf_note';
      };
      assert.deepEqual(sourcesIn(row.freshToJira), { create: await freshSource(true), update: await freshSource(false) }, `${name}, ${conflictResolution}: ${row.freshToJira.detail}`);
    }
  }
});

test('a description copied into another field under its plain-text name or another letter case is not "not copied"', () => {
  const kept = map('description', 'description', { direction: 'JIRA_TO_FRESH' });
  for (const freshField of ['description', 'description_text', 'Description']) {
    const cell = rowOf(rowsOf({ ...RULE, fieldMappings: [kept, map('customfield_5', freshField, { direction: 'FRESH_TO_JIRA' })] }), 'description').freshToJira;
    assert.equal(cell.state, 'ALLOWED', freshField);
    assert.match(cell.detail, /copies the Freshworks description into customfield_5\./, freshField);
  }
  const mirrored = rowOf(rowsOf({ ...RULE, fieldMappings: [map('description', 'description', { direction: 'FRESH_TO_JIRA' }), map('Description', 'cf_note', { direction: 'JIRA_TO_FRESH' })] }), 'description').jiraToFresh;
  assert.match(mirrored.detail, /copies the Jira description into cf_note\./);
});

test('a row that an earlier row shadows on create and on update copies the description nowhere, and the report says so', () => {
  const kept = map('description', 'description', { direction: 'FRESH_TO_JIRA' });
  const cellOf = (...fieldMappings: FieldMapping[]) => rowOf(rowsOf({ ...RULE, fieldMappings: [kept, ...fieldMappings] }), 'description').jiraToFresh;
  const copy = map('description', 'cf_note', { direction: 'JIRA_TO_FRESH' });
  assert.equal(cellOf(copy).state, 'ALLOWED');
  const shadowed = cellOf(map('customfield_1', 'custom_fields.cf_note', { direction: 'JIRA_TO_FRESH' }), copy);
  assert.equal(shadowed.state, 'OFF');
  assert.doesNotMatch(shadowed.detail, /cf_note/);
  assert.match(cellOf(map('customfield_1', 'cf_note', { direction: 'JIRA_TO_FRESH', ...CREATE_ONLY }), copy).detail, /copies the Jira description into cf_note\./);

  // The other direction, with another spelling of the Jira field.
  const back = (...fieldMappings: FieldMapping[]) => rowOf(rowsOf({ ...RULE, fieldMappings: [map('description', 'description', { direction: 'JIRA_TO_FRESH' }), ...fieldMappings] }), 'description').freshToJira;
  const into = map('customfield_5', 'description', { direction: 'FRESH_TO_JIRA' });
  assert.equal(back(into).state, 'ALLOWED');
  assert.equal(back(map('fields.customfield_5', 'cf_note', { direction: 'FRESH_TO_JIRA' }), into).state, 'OFF');
  assert.match(back(map('customfield_5', 'cf_note', { direction: 'FRESH_TO_JIRA', ...UPDATE_ONLY }), into).detail, /copies the Freshworks description into customfield_5\./);
});

test('the embedded files of the ticket description are those of the field the engine takes them from', () => {
  const issue: any = { id: '1', key: 'P-1', fields: { description: textToAdf('OWN'), customfield_1: textToAdf('CUSTOM') } };
  for (const [name, fieldMappings] of [...MAPPINGS, ...COMPETING.filter(([name]) => name !== 'another letter case')]) {
    const rule = { ...RULE, syncAttachments: false, fieldMappings };
    const docs = [true, false].map(isCreate => jiraDescriptionDoc(issue, rule, isCreate)).filter(Boolean);
    const from = [...new Set(docs.map(doc => adfToText(doc).includes('OWN') ? 'the Jira description' : 'the Jira field customfield_1'))].join(' and ');
    const [file, image] = ['recordFile', 'descriptionImage'].map(id => rowOf(rowsOf(rule), id).jiraToFresh);
    assert.equal(file.state, from ? 'DEPENDS' : 'OFF', name);
    if (!from) continue;
    assert.ok(file.detail.startsWith(`Only a file embedded in ${from} is copied`), `${name}: ${file.detail}`);
    assert.equal(image.detail.includes(`The images are those of ${from}.`), from !== 'the Jira description', `${name}: ${image.detail}`);
  }
});

test('under the losing conflict policy later description images still cross as files while attachments are on', () => {
  for (const syncAttachments of [true, false]) {
    for (const [side, conflictResolution] of [['jiraToFresh', 'FRESH_WINS'], ['freshToJira', 'JIRA_WINS']] as const) {
      const cell = rowOf(rowsOf({ ...RULE, syncAttachments, conflictResolution }), 'descriptionImage')[side];
      assert.equal(/only a manual sync sends more\./.test(cell.detail), !syncAttachments, cell.detail);
      assert.equal(/only a manual sync embeds more; new images .* because syncing attachments is on\./.test(cell.detail), syncAttachments, cell.detail);
      assert.ok(cell.settings.includes('conflictResolution'));
    }
  }
});

test('the conflict policy that keeps updates of a direction back is named on that description cell only', () => {
  for (const conflictResolution of ['LAST_WINS', 'JIRA_WINS', 'FRESH_WINS'] as const) {
    const row = rowOf(rowsOf({ ...RULE, conflictResolution }, { platform: 'freshservice' }), 'description');
    for (const [cell, winner, loses] of [[row.jiraToFresh, 'Freshservice', 'FRESH_WINS'], [row.freshToJira, 'Jira', 'JIRA_WINS']] as const) {
      const held = conflictResolution === loses;
      assert.equal(cell.detail.includes(`only by a manual sync, because ${winner} wins conflicts`), held, `${conflictResolution}: ${cell.detail}`);
      assert.equal(cell.settings.includes('conflictResolution'), held, conflictResolution);
    }
  }
});

test('blank mapping rows of an unfinished form change nothing', () => {
  const blank = [map('', ''), map('description', ''), map('', 'description', { direction: 'FRESH_TO_JIRA' })];
  assert.deepEqual(rowsOf({ ...RULE, fieldMappings: blank }), rowsOf(RULE));
  assert.doesNotThrow(() => rowsOf({ ...RULE, fieldMappings: undefined }));
});

/** Runs the description transfer over an issue whose description embeds one file; returns the private notes it added. */
async function embedDescription(h: Harness, options: Partial<IntegrationRule>, file: string, block: string): Promise<string[]> {
  const link = h.newLink();
  const notes: string[] = [];
  const issue: any = { id: '1', key: link.key, fields: { attachment: [jiraFile('101', file)], description: { type: 'doc', version: 1, content: [media('101', file, block)] } } };
  const jira: any = { getIssue: async () => issue, downloadAttachment: async () => Buffer.from('bytes') };
  const fresh: any = {
    getTicket: async () => ({ id: link.ticketId, description: `<em>[Image: ${file}]</em>` }), getConversations: async () => [],
    getAttachmentPageUrl: (id: number) => `https://fresh.invalid/attachments/${id}`, updateTicket: async () => ({}),
    addAttachmentAsNote: async (_: number, filename: string) => { notes.push(filename); return { conversation: { id: 1, attachments: [{ id: 501, name: filename }] } }; },
  };
  await syncJiraDescriptionImagesToFresh(h.db, issue, link.key, link.ticketId, link.id, jira, fresh, { ...h.db.getIntegration(RULE.id)!, ...options });
  return notes;
}

test('description images are copied to Freshworks with attachments off, and only with inline images on', async t => {
  const h = harness(t);
  for (const syncInlineImages of [true, false]) {
    const options = { syncAttachments: false, syncInlineImages };
    const cell = rowOf(rowsOf({ ...RULE, ...options }), 'descriptionImage');
    assert.deepEqual([cell.jiraToFresh.state, cell.freshToJira.state], syncInlineImages ? ['ALLOWED', 'DEPENDS'] : ['OFF', 'OFF']);

    assert.deepEqual(await embedDescription(h, options, 'picture.png', 'mediaSingle'), syncInlineImages ? ['picture.png'] : []);
    if (syncInlineImages) assert.match(cell.jiraToFresh.detail, /private note.*also when syncing attachments is off/);
  }
});

// --- What the report says ------------------------------------------------------------

test('a one-way rule copies nothing in the other direction, and still writes its pairing messages', () => {
  for (const direction of ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] as const) {
    const [own, other] = direction === 'JIRA_TO_FRESH' ? ['jiraToFresh', 'freshToJira'] as const : ['freshToJira', 'jiraToFresh'] as const;
    for (const options of COMBINATIONS) {
      const rows = rowsOf({ ...RULE, ...options, direction });
      for (const row of rows.filter(row => row.id !== 'pairing')) {
        assert.ok(row[other].state === 'OFF' || row[other].state === 'NONE', `${direction} ${row.id}: ${row[other].state}`);
      }
      assert.equal(rowOf(rows, 'pairing')[other].state, 'SERVICE');
      assert.equal(rowOf(rows, 'pairing')[own].state, 'SERVICE');
    }
  }
  const off = rowOf(rowsOf({ ...RULE, pairingCommentEnabled: false }), 'pairing');
  assert.deepEqual([off.jiraToFresh.state, off.freshToJira.state], ['OFF', 'OFF']);
});

test('no cell names a setting twice: the buttons are keyed by it', () => {
  for (const options of COMBINATIONS) {
    for (const conflictResolution of ['LAST_WINS', 'JIRA_WINS', 'FRESH_WINS'] as const) {
      for (const row of rowsOf({ ...RULE, ...options, conflictResolution })) {
        for (const { settings } of [row.jiraToFresh, row.freshToJira]) assert.equal(new Set(settings).size, settings.length, `${row.id}: ${settings}`);
      }
    }
  }
});

test('switching public comments on never gives a restricted comment a public note', () => {
  for (const options of COMBINATIONS) {
    const cell = rowOf(rowsOf({ ...RULE, ...options, syncComments: true }), 'restrictedComment').jiraToFresh;
    assert.doesNotMatch(cell.detail, /public note/);
    assert.equal(cell.state, options.syncInternalNotes ? 'ALLOWED' : 'OFF');
  }
});

test('a project of unknown type names both cases, and no statement of it is made without its condition', () => {
  const audiences = (projectType: string | undefined) => rowsOf(RULE, { projectType, platform: 'freshservice' }).map(row => row.freshToJira.audience).filter(Boolean);
  const unknown = audiences(undefined);
  assert.ok(unknown.length > 5);
  for (const audience of unknown) assert.match(audience, /^The project type is not known\. Jira Service Management: .+ Any other project: .+/);
  assert.deepEqual(audiences('unheard_of_type'), unknown);

  for (const projectType of ['service_desk', 'software']) {
    for (const audience of audiences(projectType)) assert.doesNotMatch(audience, /not known/);
  }
  const publicComment = (projectType: string) => rowOf(rowsOf(RULE, { projectType }), 'publicComment');
  assert.match(publicComment('service_desk').freshToJira.audience, /customers with access to the request/);
  assert.match(publicComment('software').freshToJira.audience, /everyone who can view the issue/);
  // The internal mark hides a comment from the portal only: Jira users who are no agents can read it too.
  for (const id of ['description', 'publicComment', 'privateNote', 'pairing', 'privateFile']) {
    assert.match(rowOf(rowsOf(RULE, { projectType: 'service_desk' }), id).freshToJira.audience, /everyone who can view the issue/i, id);
  }
  assert.match(publicComment('software').jiraToFresh.detail, /normally carry no visibility flag/);
  assert.doesNotMatch(publicComment('service_desk').jiraToFresh.detail, /normally carry no visibility flag/);
});

test('the report names the Freshworks product of the connection', () => {
  const text = (platform: string) => JSON.stringify(rowsOf({ ...RULE, direction: 'JIRA_TO_FRESH' }, { platform }));
  for (const [platform, name, others] of [['freshservice', 'Freshservice', /Freshdesk|Freshworks/], ['freshdesk', 'Freshdesk', /Freshservice|Freshworks/], ['', 'Freshworks', /Freshdesk|Freshservice/]] as const) {
    assert.ok(text(platform).includes(name), platform);
    assert.doesNotMatch(text(platform), others, platform);
  }
  assert.match(text('freshdesk'), /contacts allowed to see the tickets of their company/);
});

test('every setting of the report has its control in the editor stage it names', () => {
  /** The stage each element id of the editor is in. */
  const stageOf = new Map<string, string>();
  const open: Array<string | undefined> = [];
  const parser = new Parser({
    onopentag(_tag, attrs) {
      const stage = /^wizardTab === '(\w+)'$/.exec(attrs['x-show'] ?? '')?.[1] ?? open[open.length - 1];
      open.push(stage);
      if (attrs.id && stage) stageOf.set(attrs.id, stage);
    },
    onclosetag() { open.pop(); },
  });
  parser.write(dashboardHtml);
  parser.end();
  const settings: Array<{ label: string; stage: string; focusId: string }> = Object.values(plain(report.VISIBILITY_SETTINGS));
  for (const { label, stage, focusId } of settings) assert.equal(stageOf.get(focusId), stage, `${label}: #${focusId}`);
});
