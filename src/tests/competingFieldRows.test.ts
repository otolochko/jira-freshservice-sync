import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { descriptionToAdf } from '../services/jira/adfHelper.js';
import { previewRule } from '../services/sync/rulePreview.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import type { FieldMapping, IntegrationRule } from '../types/index.js';
import { saveConnectedIntegration } from './helpers/connections.js';

/** Several Jira -> Freshworks mapping rows into one Freshworks field: the first active row owns it (JFSHD-220). */

/** Older than every issue edit, so LAST_WINS never holds an update back. */
const TICKET_TIME = '2025-01-01T00:00:00.000Z';

const row = (jiraField: string, freshField: string, over: Partial<FieldMapping> = {}): FieldMapping =>
  ({ jiraField, freshField, direction: 'JIRA_TO_FRESH', ...over });
const paragraph = (text: string) => descriptionToAdf(`<p>${text}</p>`);
const withImage = (text: string, id: string, filename: string) => ({ type: 'doc', version: 1, content: [
  { type: 'paragraph', content: [{ type: 'text', text }] },
  { type: 'mediaSingle', attrs: { layout: 'center' }, content: [{ type: 'media', attrs: { type: 'file', id, collection: '', alt: filename } }] }
] });
const file = (id: string, filename: string) => ({ id, filename, size: 1, content: `https://test.atlassian.net/attachments/${id}` });

/** The two ticket fields with a handler path of their own, and the Jira field of their default pair. */
const OWN_FIELDS = [
  { target: 'description', own: 'description', source: paragraph, sent: (text: string) => `<p>${text}</p>` },
  { target: 'subject', own: 'summary', source: (text: string): unknown => text, sent: (text: string) => text }
] as const;

function fixture(t: TestContext, fieldMappings: FieldMapping[], fields: Record<string, unknown> = {}, over: Partial<IntegrationRule> = {}) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const rule: IntegrationRule = {
    id: 'r', name: 'Competing rows', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task',
    direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    fieldMappings, statusMappings: [], priorityMappings: [], userSync: { autoMapByEmail: false, userMappings: [] },
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: false, syncInternalNotes: false, syncAttachments: false, syncInlineImages: false, pairingCommentEnabled: false,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...over
  };
  const ids = saveConnectedIntegration(db, rule);
  const issue: any = { id: '1', key: 'P-1', fields: {
    project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'Subject', description: null, status: { name: 'Open' },
    priority: { name: 'Medium' }, assignee: null, updated: '2026-01-01T00:00:00.000Z', ...fields
  } };
  let ticket: any;
  let clock = Date.parse('2026-01-01T00:00:00.000Z');
  const writes: any[] = [];
  const uploads: string[] = [];
  const conversations: any[] = [];
  const jiraClient: any = {
    getIssue: async () => structuredClone(issue),
    getAttachmentMediaId: async () => undefined,
    downloadAttachment: async () => Buffer.from([1])
  };
  const freshClient: any = {
    getTicket: async () => structuredClone(ticket),
    createTicket: async ({ customFields, standardFields, ...params }: any) => {
      ticket = { status: 2, priority: 2, ...params, ...standardFields, id: 10, custom_fields: { ...customFields }, updated_at: TICKET_TIME };
      return structuredClone(ticket);
    },
    updateTicket: async (_id: number, payload: any) => {
      writes.push(structuredClone(payload));
      const { customFields, ...standard } = payload;
      Object.assign(ticket, standard);
      Object.assign(ticket.custom_fields, customFields);
      return structuredClone(ticket);
    },
    getConversations: async () => structuredClone(conversations),
    getAttachmentPageUrl: (id: number) => `https://test.freshservice.com/helpdesk/attachments/${id}`,
    addAttachmentAsNote: async (_id: number, filename: string, _bytes: Buffer, body: string) => {
      uploads.push(filename);
      const note = { id: 100 + uploads.length, body, private: true, attachments: [{ id: 1000 + uploads.length, name: filename }] };
      conversations.push(note);
      return { conversation: structuredClone(note) };
    }
  };
  const clients = { ...ids, jiraClient, freshClient };
  const engine = new SyncEngine(db);
  engine.getClients = () => clients;
  /** One run of the issue; returns the ticket writes it made. */
  const run = async (event: { triggerSource?: 'POLLING' | 'MANUAL'; forceFieldSync?: boolean } = {}) => {
    writes.length = 0;
    assert.equal(await engine.handleJiraEvent({ integrationId: rule.id, issue: structuredClone(issue), triggerSource: 'POLLING', ...event }), true);
    return structuredClone(writes);
  };
  return {
    db, ids, rule, issue, uploads, run,
    get ticket() { return ticket; },
    edit(changed: Record<string, unknown>) {
      Object.assign(issue.fields, changed, { updated: new Date(clock += 1000).toISOString() });
      return run();
    },
    link: () => db.getSyncLinkByJiraKey(ids.jiraConnectionId, 'P-1')!,
    preview: () => previewRule(db, clients, db.getIntegration(rule.id)!, { jiraKey: 'P-1' })
  };
}

for (const { target, own, source, sent } of OWN_FIELDS) {
  for (const [first, second] of [[own, 'customfield_9'], ['customfield_9', own]]) {
    test(`${target} from ${first}, then ${second}: the first row gives the created value and only its edits are sent`, async t => {
      const f = fixture(t, [row(first, target), row(second, target)], { [first]: source('First'), [second]: source('Second') });
      await f.run();
      assert.equal(f.ticket[target], sent('First'));

      assert.deepEqual(await f.edit({ [first]: source('First edited') }), [{ [target]: sent('First edited') }]);
      assert.deepEqual(await f.edit({ [second]: source('Second edited') }), []);
      assert.equal(f.ticket[target], sent('First edited'));
    });
  }

  test(`${target}: with a first row for create or for update only, the other event takes the next row`, async t => {
    const fields = { [own]: source('First'), customfield_9: source('Second') };

    const createOnly = fixture(t, [row(own, target, { syncOnUpdate: false }), row('customfield_9', target)], { ...fields });
    await createOnly.run();
    assert.equal(createOnly.ticket[target], sent('First'));
    assert.deepEqual(await createOnly.edit({ [own]: source('First edited') }), []);
    assert.deepEqual(await createOnly.edit({ customfield_9: source('Second edited') }), [{ [target]: sent('Second edited') }]);

    const updateOnly = fixture(t, [row(own, target, { syncOnCreate: false }), row('customfield_9', target)], { ...fields });
    await updateOnly.run();
    assert.equal(updateOnly.ticket[target], sent('Second'));
    assert.deepEqual(await updateOnly.edit({ customfield_9: source('Second edited') }), []);
    assert.deepEqual(await updateOnly.edit({ [own]: source('First edited') }), [{ [target]: sent('First edited') }]);
  });
}

for (const [first, second] of [['description', 'customfield_9'], ['customfield_9', 'description']]) {
  test(`description images, ${first} before ${second}: only the first row's file is transferred, on create and on update`, async t => {
    const f = fixture(t, [row(first, 'description'), row(second, 'description')], {
      [first]: withImage('First', '900', 'first.png'), [second]: withImage('Second', '901', 'second.png'),
      attachment: [file('900', 'first.png'), file('901', 'second.png')]
    }, { syncInlineImages: true });
    const embedded = (text: string, id: number) =>
      new RegExp(`^<p>${text}</p><p><img [^>]*src="https://test\\.freshservice\\.com/helpdesk/attachments/${id}"`);

    await f.run();
    assert.deepEqual(f.uploads, ['first.png']);
    assert.match(f.ticket.description, embedded('First', 1001));

    await f.edit({
      [first]: withImage('First edited', '902', 'first-new.png'), [second]: withImage('Second edited', '903', 'second-new.png'),
      attachment: [...f.issue.fields.attachment, file('902', 'first-new.png'), file('903', 'second-new.png')]
    });
    assert.deepEqual(f.uploads, ['first.png', 'first-new.png']);
    assert.match(f.ticket.description, embedded('First edited', 1002));
  });
}

for (const [first, second] of [['cf_x', 'custom_fields.cf_x'], ['custom_fields.cf_x', 'cf_x']]) {
  test(`a standard field, and a custom field spelled ${first} then ${second}: the first row's value, and only its edits`, async t => {
    const f = fixture(t, [row('customfield_1', 'category'), row('customfield_2', 'category'), row('customfield_3', first), row('customfield_4', second)],
      { customfield_1: 'One', customfield_2: 'Two', customfield_3: 'Three', customfield_4: 'Four' });
    await f.run();
    assert.equal(f.ticket.category, 'One');
    assert.deepEqual(f.ticket.custom_fields, { cf_x: 'Three' });

    assert.deepEqual(await f.edit({ customfield_2: 'Two edited', customfield_4: 'Four edited' }), []);
    assert.deepEqual(await f.edit({ customfield_1: 'One edited' }), [{ category: 'One edited' }]);
    assert.deepEqual(await f.edit({ customfield_3: 'Three edited' }), [{ customFields: { cf_x: 'Three edited' } }]);
  });
}

test('a custom field named status next to a mapping into the standard status is compared by its own Jira field', async t => {
  const f = fixture(t, [row('customfield_1', 'status'), row('customfield_2', 'custom_fields.status')],
    { customfield_1: '3', customfield_2: 'Blocked' });
  await f.run();
  assert.deepEqual(f.ticket.custom_fields, { status: 'Blocked' });

  assert.deepEqual(await f.edit({ customfield_2: 'Released' }), [{ customFields: { status: 'Released' } }]);
});

test('without a Jira baseline a custom field named status is not held back with a held ticket status', async t => {
  const f = fixture(t, [row('customfield_1', 'status'), row('customfield_2', 'custom_fields.status')],
    { customfield_1: '3', customfield_2: 'Blocked' });
  await f.run();
  const link = f.link();
  delete link.metadata!.jiraSnapshot;
  link.metadata!.freshSnapshot!.status = f.ticket.status;
  link.metadata!.unsyncedStatus = { side: 'FRESH', status: f.ticket.status };
  f.db.saveSyncLink(link);
  const [write] = await f.edit({ customfield_1: '4', customfield_2: 'Released' });
  assert.deepEqual([write.customFields, write.status], [{ status: 'Released' }, undefined]);
});

test('a first row whose Jira user has no agent leaves the field out: the next row does not fill it', async t => {
  const f = fixture(t, [row('customfield_1', 'cf_x'), row('customfield_2', 'cf_x')],
    { customfield_1: { accountId: 'u1', displayName: 'Ann' }, customfield_2: 'Second' });
  await f.run();
  assert.deepEqual(f.ticket.custom_fields, {});
  assert.deepEqual(f.db.getLogs(100, 0, 'SKIPPED').map(log => log.message),
    ['Freshworks field value not written: cf_x (no Freshworks agent is mapped to Jira user "Ann")']);

  assert.deepEqual(await f.edit({ customfield_2: 'Second edited' }), []);
});

test('an empty first row leaves the field to itself: the next row does not fill in for it', async t => {
  for (const empty of [null, undefined]) {
    const f = fixture(t, [row('customfield_1', 'cf_x'), row('customfield_2', 'cf_x'), row('customfield_3', 'description'), row('description', 'description')],
      { customfield_1: empty, customfield_2: 'Second', customfield_3: empty, description: paragraph('Second') });
    await f.run();
    assert.equal(f.ticket.custom_fields.cf_x ?? null, null);
    assert.equal(f.ticket.description, '');
    assert.deepEqual(await f.edit({ customfield_2: 'Second edited', description: paragraph('Second edited') }), []);
  }

  // The subject is required, so nothing is created from an empty first row.
  const f = fixture(t, [row('customfield_1', 'subject'), row('summary', 'subject')], { customfield_1: null });
  await assert.rejects(f.run(), /subject is required/);
  assert.equal(f.ticket, undefined);
});

/** A pair as the version before JFSHD-220 left it: the ticket and its baseline hold the last row's text. */
async function upgradedPair(t: TestContext) {
  const rows = [row('description', 'description'), row('customfield_9', 'description')];
  const f = fixture(t, rows, { description: paragraph('First'), customfield_9: paragraph('Second') });
  await f.run();
  // The stored signatures are those of the same two rows, which that version computed the same way.
  f.ticket.description = '<p>Second</p>';
  const link = f.link();
  link.metadata!.freshSnapshot!.description = '<p>Second</p>';
  f.db.saveSyncLink(link);
  return { ...f, f, firstRowOnly: () => f.db.saveIntegration({ ...f.rule, ...f.ids, fieldMappings: rows.slice(0, 1) }) };
}

test('an upgraded pair keeps the last row\'s text on an unrelated change, until the unused row is removed', async t => {
  const { f, firstRowOnly } = await upgradedPair(t);
  assert.deepEqual(await f.edit({ priority: { name: 'High' } }), [{ priority: 3 }]);
  assert.equal(f.ticket.description, '<p>Second</p>');

  firstRowOnly();
  assert.deepEqual(await f.run(), [{ description: '<p>First</p>' }]);
});

test('a forced run from Jira writes the first row\'s text to an upgraded pair', async t => {
  const { f } = await upgradedPair(t);
  const writes = await f.run({ triggerSource: 'MANUAL', forceFieldSync: true });
  assert.deepEqual(writes.map(write => write.description), ['<p>First</p>']);
});

test('rule preview proposes the first row\'s value for an unlinked and for a linked issue', async t => {
  const f = fixture(t, [
    row('summary', 'subject'), row('customfield_8', 'subject'),
    row('description', 'description'), row('customfield_9', 'description'),
    row('customfield_1', 'cf_x'), row('customfield_2', 'custom_fields.cf_x')
  ], { description: paragraph('First'), customfield_9: paragraph('Second'), customfield_8: 'Other subject', customfield_1: 'One', customfield_2: 'Two' });
  const proposed = async (action: string) => {
    const result = await f.preview();
    assert.equal(result.action, action);
    assert.deepEqual(result.errors, []);
    return ['subject', 'description', 'custom_fields.cf_x'].map(name => result.fields.find(field => field.field === name)?.proposed);
  };
  assert.deepEqual(await proposed('CREATE'), ['Subject', '<p>First</p>', 'One']);

  await f.run();
  Object.assign(f.ticket, { subject: 'Other subject', description: '<p>Second</p>', custom_fields: { cf_x: 'Two' } });
  assert.deepEqual(await proposed('UPDATE'), ['Subject', '<p>First</p>', 'One']);
});
