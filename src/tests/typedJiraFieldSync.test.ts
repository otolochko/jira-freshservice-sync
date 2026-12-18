import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { descriptionToAdf } from '../services/jira/adfHelper.js';
import { buildFreshBaseline, buildJiraBaseline, mappingSignatures } from '../services/sync/linkSnapshots.js';
import type { JiraFieldMetaMap } from '../services/sync/jiraFieldShaping.js';
import type { FieldMapping, IntegrationRule, SyncLink } from '../types/index.js';
import { saveConnectedIntegration } from './helpers/connections.js';

// JFSHD-106 end to end: typed Jira fields written from Freshworks, read back the way Jira Cloud returns them,
// and no echo in either direction (Project Pitfalls §1).

const SITE = 'https://test.atlassian.net';
const AGENT_ACCOUNT = '557058:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const STRANGER_ACCOUNT = '557058:ffffffff-0000-1111-2222-333333333333';
const PEOPLE: Record<string, string> = { [AGENT_ACCOUNT]: 'Agent Smith', [STRANGER_ACCOUNT]: 'Stranger' };
const TYPES = 'com.atlassian.jira.plugin.system.customfieldtypes';

/** The project's edit and create screen, as editmeta and createmeta return it. */
const SCREEN: JiraFieldMetaMap = {
  customfield_10: { name: 'Tier', schema: { type: 'option', custom: `${TYPES}:select` },
    allowedValues: [{ id: '1', value: 'Gold' }, { id: '2', value: 'Silver' }] },
  customfield_11: { name: 'Modules', schema: { type: 'array', items: 'option', custom: `${TYPES}:multiselect` },
    allowedValues: [{ id: '11', value: 'A' }, { id: '12', value: 'B' }, { id: '13', value: 'C' }] },
  customfield_12: { name: 'Notes', schema: { type: 'string', custom: `${TYPES}:textarea` } },
  customfield_13: { name: 'Count', schema: { type: 'number', custom: `${TYPES}:float` } },
  customfield_14: { name: 'Due', schema: { type: 'date', custom: `${TYPES}:datepicker` } },
  customfield_15: { name: 'When', schema: { type: 'datetime', custom: `${TYPES}:datetime` } },
  customfield_16: { name: 'Owner', schema: { type: 'user', custom: `${TYPES}:userpicker` } },
  labels: { name: 'Labels', schema: { type: 'array', items: 'string', system: 'labels' } }
};

const MAPPINGS: FieldMapping[] = ([
  ['customfield_10', 'cf_tier'], ['customfield_11', 'cf_modules'], ['customfield_12', 'cf_notes'], ['customfield_13', 'cf_count'],
  ['customfield_14', 'cf_due'], ['customfield_15', 'cf_when'], ['customfield_16', 'cf_owner'], ['labels', 'cf_tags']
] as const).map(([jiraField, freshField]) => ({ jiraField, freshField, direction: 'BIDIRECTIONAL' }));

/** One Freshworks value per mapped field, and the payload Jira Cloud accepts for each. */
const FRESH_VALUES = { cf_tier: 'Gold', cf_modules: ['C', 'A'], cf_notes: 'Line 1', cf_count: 5, cf_due: '2026-12-10',
  cf_when: '2026-12-10T08:30:00Z', cf_owner: 7, cf_tags: ['beta', 'alpha'] };
const SHAPED = { customfield_10: { id: '1' }, customfield_11: [{ id: '13' }, { id: '11' }], customfield_12: descriptionToAdf('Line 1'),
  customfield_13: 5, customfield_14: '2026-12-10', customfield_15: '2026-12-10T08:30:00.000+0000',
  customfield_16: { accountId: AGENT_ACCOUNT }, labels: ['beta', 'alpha'] };
const EMPTY_FRESH = Object.fromEntries(Object.keys(FRESH_VALUES).map(key => [key, null]));
const EMPTY_JIRA = { ...Object.fromEntries(Object.keys(SCREEN).map(key => [key, null])), labels: [] };

const rejected = (field: string, message: string) =>
  Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data: { errors: { [field]: message } } } });

const expandedUser = (accountId: string) => ({ self: `${SITE}/rest/api/3/user?accountId=${accountId}`, accountId,
  displayName: PEOPLE[accountId], avatarUrls: { '48x48': `https://avatar.example/${accountId}/48` }, active: true });

/**
 * One written value as Jira Cloud stores and returns it: options and users expanded, multi-select in option order,
 * ADF paragraphs with a localId, datetimes in the user's +0200 offset, labels sorted. With `strict`, a value of the
 * wrong shape is rejected with 400 like Jira does; without, it is stored as sent.
 */
function storeLikeJira(field: string, value: any, strict: boolean): any {
  const meta = SCREEN[field];
  if (!meta?.schema) return structuredClone(value);
  if (value === null || value === undefined) return meta.schema.items === 'string' ? [] : null;
  const reject = (message: string) => {
    if (strict) throw rejected(field, message);
    return structuredClone(value);
  };
  const option = (wanted: any) => {
    const found = meta.allowedValues!.find(o => wanted && typeof wanted === 'object' && (o.id === wanted.id || o.value === wanted.value));
    return found && { self: `${SITE}/rest/api/3/customFieldOption/${found.id}`, value: found.value, id: found.id };
  };
  switch (meta.schema.type) {
    case 'option': return option(value) ?? reject(`Specify a valid 'id' or 'name' for ${meta.name}`);
    case 'array': {
      if (!Array.isArray(value)) return reject(`${meta.name} must be a list`);
      if (meta.schema.items === 'string') {
        return value.every(label => typeof label === 'string' && !/\s/.test(label)) ? [...value].sort() : reject('The label must not contain spaces.');
      }
      const options = value.map(option);
      if (options.some(entry => !entry)) return reject(`Specify a valid 'id' or 'name' for ${meta.name}`);
      const order = (entry: any) => meta.allowedValues!.findIndex(o => o.id === entry.id);
      return options.sort((a, b) => order(a) - order(b));
    }
    case 'string':
      if (value?.type !== 'doc') return reject('Operation value must be an Atlassian Document (see the Atlassian Document Format)');
      return { ...structuredClone(value), content: value.content.map((node: any, index: number) => ({ ...structuredClone(node), attrs: { localId: `p${index}` } })) };
    case 'number': return typeof value === 'number' ? value : reject(`Operation value must be a number`);
    case 'date': return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : reject(`Error parsing date string: ${value}`);
    case 'datetime': {
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{4}$/.test(value)) return reject(`Error parsing date string: ${value}`);
      const instant = Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
      return new Date(instant + 2 * 3_600_000).toISOString().replace('Z', '+0200');
    }
    case 'user': return PEOPLE[value?.accountId] ? expandedUser(value.accountId) : reject('Specify a valid value for Owner');
    default: return structuredClone(value);
  }
}

/**
 * A linked pair (or, with `linked: false`, an unlinked ticket) between a fake Jira Cloud and a fake Freshworks, with a real
 * in-memory database and sync engine. `editMeta: false`: Jira's edit screen metadata cannot be read (and Jira stores what it gets).
 */
function fixture(t: TestContext, options: { linked?: boolean; editMeta?: boolean; synced?: boolean; rule?: Partial<IntegrationRule>;
  /** cf_due as a Freshservice date field that holds a time, on a connection with this time zone of dates. */
  timedDue?: { dateTimezone?: string } } = {}) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const rule: IntegrationRule = {
    id: 'rule', name: 'Typed fields', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task',
    direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: MAPPINGS,
    statusMappings: [{ jiraStatus: 'To Do', freshStatus: 2 }], priorityMappings: [{ jiraPriority: 'Low', freshPriority: 1 }],
    userSync: { autoMapByEmail: false, userMappings: [{ freshUserId: 7, jiraAccountId: AGENT_ACCOUNT, freshEmail: 'agent@example.com' }] },
    issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: false, syncAttachments: false, syncInternalNotes: false, syncInlineImages: false, pairingCommentEnabled: false,
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', ...options.rule
  };
  const ids = saveConnectedIntegration(db, rule);
  const strict = options.editMeta !== false;
  let clock = Date.parse('2026-12-01T10:00:00Z');
  const tick = () => new Date(clock += 60_000).toISOString();
  /** Every value Jira accepted in one write, validated before any is stored, as one PUT does. */
  const storeAll = (fields: Record<string, any>) => Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, storeLikeJira(key, value, strict)]));

  const issue: any = { id: '1', key: 'P-1', fields: {
    project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'subject', description: null,
    status: { name: 'To Do', statusCategory: { key: 'new' } }, priority: { name: 'Low' }, assignee: null,
    ...EMPTY_JIRA, ...(options.synced ? storeAll(SHAPED) : {}), updated: tick()
  } };
  const jiraWrites = { updates: [] as Array<{ fields: Record<string, any>; description?: unknown }>, creates: [] as any[], createMeta: [] as string[][] };
  /** Remote writes that fail (HTTP 503) before the next one succeeds, as a job that is retried sees them. */
  const fail = { jira: 0, fresh: 0, catalogue: 0 };
  const jira: any = {
    getIssue: async () => structuredClone(issue),
    getEditMeta: async () => options.editMeta === false ? {} : structuredClone(SCREEN),
    getCreateFieldMeta: async (projectKey: string, issueType: string) => {
      jiraWrites.createMeta.push([projectKey, issueType]);
      return Object.fromEntries(Object.entries(structuredClone(SCREEN)).map(([fieldId, meta]) => [fieldId, { fieldId, required: false, ...meta }]));
    },
    validateFieldsAgainstEditMeta: async (_key: string, fields: any) => ({ validFields: fields, droppedFields: [] }),
    updateIssue: async (_key: string, fields: Record<string, any>, description?: unknown) => {
      if (fail.jira > 0) { fail.jira--; throw Object.assign(new Error('Jira is down'), { response: { status: 503 } }); }
      jiraWrites.updates.push(structuredClone(description === undefined ? { fields } : { fields, description }));
      Object.assign(issue.fields, storeAll(fields), { updated: tick() });
      if (description !== undefined) issue.fields.description = typeof description === 'string' ? descriptionToAdf(description) : structuredClone(description);
    },
    createIssue: async (params: any) => {
      jiraWrites.creates.push(structuredClone(params));
      issue.fields = { ...issue.fields, ...EMPTY_JIRA, summary: params.summary, description: params.description ? descriptionToAdf(params.description) : null,
        priority: { name: params.priorityName ?? 'Medium' }, ...storeAll(params.customFields ?? {}), updated: tick() };
      return { id: '1', key: 'P-1' };
    },
    findCreationMarker: async () => [],
    createRemoteLink: async () => null,
    transitionIssueToStatus: async () => false
  };

  const ticket: any = { id: 1, subject: 'subject', description: '', status: 2, priority: 1, responder_id: null,
    custom_fields: { ...EMPTY_FRESH, ...(options.synced ? FRESH_VALUES : {}) }, updated_at: tick() };
  const freshWrites: any[] = [];
  /** The catalogue each read of the field types or timed date fields asked for, with the workspace it named. */
  const catalogueReads: Array<[string, number | undefined]> = [];
  /** Freshservice stores a date field that holds a time as an instant in UTC; a date alone is midnight UTC. */
  const storeDue = (value: unknown) => options.timedDue && typeof value === 'string' ? new Date(value).toISOString().replace('.000Z', 'Z') : value;
  const fresh: any = {
    dateTimezone: options.timedDue?.dateTimezone,
    getTimedDateFields: async (workspaceId?: number) => {
      catalogueReads.push(['timed dates', workspaceId]);
      if (fail.catalogue > 0) { fail.catalogue--; throw Object.assign(new Error('Freshworks is down'), { response: { status: 503 } }); }
      return new Set(options.timedDue ? ['cf_due'] : []);
    },
    getTicket: async () => structuredClone(ticket),
    getTicketUrl: (id: number) => `https://fresh.invalid/${id}`,
    findAgentByEmail: async () => null,
    // Freshdesk clears a text or paragraph field with '' and rejects null.
    getTicketFieldTypes: async (workspaceId?: number) => catalogueReads.push(['field types', workspaceId]) && new Map([['cf_notes', 'custom_paragraph'], ['cf_tier', 'custom_dropdown'], ['cf_count', 'custom_number']]),
    updateTicket: async (_id: number, payload: any) => {
      if (fail.fresh > 0) { fail.fresh--; throw Object.assign(new Error('Freshworks is down'), { response: { status: 503 } }); }
      freshWrites.push(structuredClone(payload));
      const { customFields, responderId, ...rest } = payload;
      Object.assign(ticket, structuredClone(rest), { updated_at: tick() });
      if (customFields) ticket.custom_fields = { ...ticket.custom_fields, ...structuredClone(customFields) };
      if (customFields && Object.hasOwn(customFields, 'cf_due')) ticket.custom_fields.cf_due = storeDue(customFields.cf_due);
      if (responderId !== undefined) ticket.responder_id = responderId;
      return structuredClone(ticket);
    }
  };

  /** Saves the pair with baselines of both records as they are now; `customize` adjusts the link before it is saved. */
  const saveLink = (customize: (link: SyncLink) => void = () => {}) => {
    const jiraBase = buildJiraBaseline(issue, rule);
    const freshBase = buildFreshBaseline(ticket, rule);
    const link = { id: 'link', integrationId: 'rule', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 1,
      jiraChecksum: jiraBase.checksum, freshChecksum: freshBase.checksum,
      metadata: { jiraSnapshot: jiraBase.snapshot, freshSnapshot: freshBase.snapshot,
        jiraMappingSignatures: mappingSignatures(rule, 'JIRA_TO_FRESH'), freshMappingSignatures: mappingSignatures(rule, 'FRESH_TO_JIRA') } } as SyncLink;
    customize(link);
    db.saveSyncLink(link);
  };
  if (options.linked !== false) saveLink();

  const engine = () => {
    const instance: any = new SyncEngine(db);
    instance.getClients = () => ({ jiraClient: jira, freshClient: fresh, ...ids });
    return instance;
  };
  const poll = async (side: 'jira' | 'fresh') => side === 'jira'
    ? engine().handleJiraEvent({ issue: { key: 'P-1' }, triggerSource: 'POLLING' })
    : engine().handleFreshEvent({ ticket: { id: 1 }, triggerSource: 'POLLING' });
  const pollAround = async () => { for (const side of ['jira', 'fresh', 'jira', 'fresh'] as const) await poll(side); };
  const editFresh = (customFields: Record<string, unknown>) =>
    Object.assign(ticket, { custom_fields: { ...ticket.custom_fields, ...customFields }, updated_at: tick() });
  /** A Jira user edits the issue: values in the request shape, stored the way Jira stores them. */
  const editJira = (fields: Record<string, unknown>) => Object.assign(issue.fields, storeAll(fields), { updated: tick() });
  const logs = (prefix: string) => db.getLogs(500).filter(log => log.message.startsWith(prefix));
  const stored = (): SyncLink => db.getSyncLinkByFreshId(ids.freshConnectionId, 1)!;
  return { db, fresh, issue, ticket, jiraWrites, freshWrites, catalogueReads, poll, pollAround, editFresh, editJira, logs, stored, saveLink, rule, tick, fail };
}

// --- Freshworks -> Jira ---

test('a Freshworks update writes each mapped value in the shape of its Jira field, and Jira\'s readback is no change (LAST_WINS)', async t => {
  const f = fixture(t);
  f.editFresh(FRESH_VALUES);
  await f.poll('fresh');
  assert.deepEqual(f.jiraWrites.updates, [{ fields: SHAPED }]);
  // Jira returned them its own way: expanded, reordered, another offset, extra ADF attributes, sorted labels.
  assert.deepEqual(f.issue.fields.customfield_11.map((o: any) => o.value), ['A', 'C']);
  assert.equal(f.issue.fields.customfield_15, '2026-12-10T10:30:00.000+0200');
  assert.deepEqual(f.issue.fields.labels, ['alpha', 'beta']);
  assert.equal(f.issue.fields.customfield_16.displayName, 'Agent Smith');
  assert.deepEqual(f.logs('Jira field value not written'), []);

  await f.pollAround();
  assert.equal(f.jiraWrites.updates.length, 1, 'no further Jira write');
  assert.deepEqual(f.freshWrites, [], 'the Jira readback is not copied back to Freshworks');
  assert.equal(f.logs('No field changes for Freshworks ticket').length, 1, 'the readback was compared field by field, not skipped');
});

test('a Jira issue created from Freshworks gets shaped create fields from the create screen, and polling writes nothing more', async t => {
  const f = fixture(t, { linked: false });
  // An agent e-mail found in the user mappings names the Jira account as well as the agent id does.
  f.editFresh({ ...FRESH_VALUES, cf_owner: 'agent@example.com' });
  await f.poll('fresh');
  assert.equal(f.jiraWrites.creates.length, 1);
  assert.deepEqual(f.jiraWrites.creates[0].customFields, SHAPED);
  assert.deepEqual(f.jiraWrites.createMeta, [['P', 'Task']]);
  assert.deepEqual(f.logs('Jira field value not written'), []);

  const jiraUpdates = f.jiraWrites.updates.length; // the creation marker cleanup
  const freshWrites = f.freshWrites.length;
  await f.pollAround();
  assert.equal(f.jiraWrites.updates.length, jiraUpdates);
  assert.equal(f.freshWrites.length, freshWrites);
  assert.equal(f.jiraWrites.creates.length, 1);
});

test('values Jira cannot accept leave just their fields out with one SKIPPED entry naming each, and the job succeeds', async t => {
  const f = fixture(t);
  f.editFresh({ cf_tier: 'Platinum', cf_tags: ['needs review'], cf_owner: 99, cf_count: 5 });
  await f.poll('fresh');
  assert.deepEqual(f.jiraWrites.updates, [{ fields: { customfield_13: 5 } }]);
  const skipped = f.logs('Jira field value not written');
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].status, 'SKIPPED');
  for (const part of ['customfield_10 ("Platinum" is not an allowed value)', 'customfield_16 (no Jira user is mapped to "99")',
    'labels (label "needs review" contains a space)']) assert.ok(skipped[0].message.includes(part), skipped[0].message);
  assert.deepEqual(f.db.getLogs(500, 0, 'FAILED'), []);
  assert.deepEqual(f.stored().metadata?.pendingJiraFields, [], 'not kept pending: the value would be rejected again');

  await f.pollAround();
  assert.equal(f.jiraWrites.updates.length, 1);
  assert.deepEqual(f.freshWrites, [], 'the old Jira values do not overwrite the ticket');
  assert.equal(f.logs('Jira field value not written').length, 1, 'logged once per Freshworks change');
});

test('without edit screen metadata the values are sent as mapped, with a SKIPPED diagnostic', async t => {
  const f = fixture(t, { editMeta: false });
  f.editFresh({ cf_tier: 'Gold', cf_count: 5, cf_owner: 7, cf_tags: ['beta'] });
  await f.poll('fresh');
  assert.deepEqual(f.jiraWrites.updates, [{ fields: { customfield_10: 'Gold', customfield_13: 5, customfield_16: 7, labels: ['beta'] } }]);
  const diagnostic = f.logs('Jira edit screen metadata could not be read');
  assert.equal(diagnostic.length, 1);
  assert.equal(diagnostic[0].status, 'SKIPPED');
  assert.match(diagnostic[0].message, /sent customfield_10, customfield_13, customfield_16 without shaping them by field type/);
  assert.deepEqual(f.logs('Jira field value not written'), []);
});

// --- Jira -> Freshworks ---

test('a Jira user picker writes the mapped Freshworks agent id and a paragraph plain text; an avatar change writes nothing', async t => {
  const f = fixture(t);
  f.editJira({ customfield_16: { accountId: AGENT_ACCOUNT }, customfield_12: descriptionToAdf('<p>Line 1</p><p>Line 2</p>') });
  await f.poll('jira');
  assert.deepEqual(f.freshWrites, [{ customFields: { cf_owner: 7, cf_notes: 'Line 1\nLine 2' } }]);

  await f.poll('fresh');
  assert.deepEqual(f.jiraWrites.updates, [], 'the Freshworks write is not copied back to Jira');

  Object.assign(f.issue.fields.customfield_16, { displayName: 'Agent Smith (Ops)', avatarUrls: { '48x48': 'https://avatar.example/new/48' } });
  f.issue.fields.updated = f.tick();
  await f.pollAround();
  assert.equal(f.freshWrites.length, 1, 'only the profile of the same user changed');
  assert.deepEqual(f.jiraWrites.updates, []);
  assert.equal(f.logs('No field changes for Freshworks ticket').length, 1, 'the changed user object was compared, not skipped');
});

test('a Jira user without a Freshworks agent leaves the field out with one SKIPPED entry per Jira change; the fallback agent is not used', async t => {
  const f = fixture(t, { rule: { userSync: { autoMapByEmail: false, fallbackFreshUserId: 500,
    userMappings: [{ freshUserId: 7, jiraAccountId: AGENT_ACCOUNT, freshEmail: 'agent@example.com' }] } } });
  f.editJira({ customfield_16: { accountId: STRANGER_ACCOUNT } });
  await f.poll('jira');
  assert.deepEqual(f.freshWrites, []);
  const skipped = () => f.logs('Freshworks field value not written');
  assert.deepEqual(skipped().map(log => [log.status, log.message]),
    [['SKIPPED', 'Freshworks field value not written: cf_owner (no Freshworks agent is mapped to Jira user "Stranger")']]);

  await f.poll('jira');
  f.editJira({ summary: 'renamed' });
  await f.poll('jira');
  assert.deepEqual(f.freshWrites, [{ subject: 'renamed' }], 'other fields still flow');
  assert.equal(skipped().length, 1, 'not repeated while the user field is unchanged');
  assert.equal(f.ticket.custom_fields.cf_owner, null);
});

test('a Jira value set where the Jira baseline has no entry for the field is copied to Freshworks', async t => {
  const f = fixture(t);
  // A link created from Freshworks has no baseline entry for a field the create did not write.
  f.saveLink(link => { delete link.metadata!.jiraSnapshot!.customFields!.customfield_10; link.jiraChecksum = undefined; });
  f.editJira({ customfield_10: { id: '2' } });
  await f.poll('jira');
  assert.deepEqual(f.freshWrites.map(write => write.customFields?.cf_tier), ['Silver']);
});

test('a skipped Jira user is not logged by runs whose field sync the conflict policy suppresses (FRESH_WINS)', async t => {
  const f = fixture(t, { rule: { conflictResolution: 'FRESH_WINS' } });
  f.editJira({ customfield_16: { accountId: STRANGER_ACCOUNT } });
  for (let i = 0; i < 3; i++) await f.poll('jira');
  assert.deepEqual(f.freshWrites, []);
  assert.deepEqual(f.logs('Freshworks field value not written'), []);
});

test('a create names its skipped fields once, with the new issue key, after the issue exists', async t => {
  const f = fixture(t, { linked: false });
  f.editFresh({ cf_tier: 'Platinum', cf_count: 5 });
  await f.poll('fresh');
  assert.equal(f.jiraWrites.creates.length, 1);
  assert.equal(f.jiraWrites.creates[0].customFields.customfield_10, undefined);
  assert.deepEqual(f.logs('Jira field value not written').map(log => [log.action, log.jiraKey, log.message]),
    [['CREATE_ISSUE', 'P-1', 'Jira field value not written: customfield_10 ("Platinum" is not an allowed value)']]);
});

test('an emptied Jira paragraph clears a Freshworks paragraph with an empty string, other fields with null', async t => {
  const f = fixture(t, { synced: true });
  f.saveLink();
  f.editJira({ customfield_12: null, customfield_10: null });
  await f.poll('jira');
  assert.equal(f.freshWrites.length, 1);
  assert.equal(f.freshWrites[0].customFields.cf_notes, '');
  assert.equal(f.freshWrites[0].customFields.cf_tier, null);
});

test('clearing a text field and a timed date read the field catalogue of the workspace of the rule (JFSHD-190)', async t => {
  for (const freshWorkspaceId of [3, undefined]) {
    const f = fixture(t, { synced: true, timedDue: { dateTimezone: 'Europe/Copenhagen' }, rule: { freshWorkspaceId } });
    f.saveLink();
    f.editJira({ customfield_12: null, customfield_14: '2026-12-20' });
    await f.poll('jira');
    assert.equal(f.freshWrites[0].customFields.cf_notes, '');
    assert.deepEqual([...new Set(f.catalogueReads.map(read => JSON.stringify(read)))].sort(),
      [JSON.stringify(['field types', freshWorkspaceId]), JSON.stringify(['timed dates', freshWorkspaceId])].sort(), String(freshWorkspaceId));
    assert.ok(f.catalogueReads.length >= 2);
  }
});

test('a failed write that is retried names its skipped fields once, in both directions', async t => {
  const f = fixture(t);
  f.editFresh({ cf_tier: 'Platinum', cf_count: 5 });
  f.fail.jira = 1;
  await assert.rejects(f.poll('fresh'), /Jira is down/);
  assert.deepEqual(f.logs('Jira field value not written'), [], 'nothing is logged before the write succeeds');
  await f.poll('fresh');
  assert.deepEqual(f.jiraWrites.updates.map(update => update.fields), [{ customfield_13: 5 }]);
  assert.equal(f.logs('Jira field value not written').length, 1);

  f.editJira({ customfield_16: { accountId: STRANGER_ACCOUNT }, summary: 'renamed' });
  f.fail.fresh = 1;
  await assert.rejects(f.poll('jira'), /Freshworks is down/);
  assert.deepEqual(f.logs('Freshworks field value not written'), []);
  await f.poll('jira');
  assert.equal(f.logs('Freshworks field value not written').length, 1);
});

// --- Upgrade ---

test('a link whose Jira snapshot holds raw expanded values from before JFSHD-106 polls without any write', async t => {
  const f = fixture(t, { linked: false, synced: true });
  const current = buildJiraBaseline(f.issue, f.rule).snapshot.customFields!;
  // Stored before the upgrade: the same values as Jira rendered them then (old site link, option order, offset,
  // ADF without localId, older user profile). The old JSON comparison saw each of them as a Jira change.
  const before: Record<string, unknown> = {
    customfield_10: { ...current.customfield_10, self: 'https://old-site.atlassian.net/rest/api/3/customFieldOption/1' },
    customfield_11: [...current.customfield_11].reverse(),
    customfield_12: descriptionToAdf('Line 1'),
    customfield_15: '2026-12-10T09:30:00.000+0100',
    customfield_16: { ...current.customfield_16, displayName: 'A. Smith', avatarUrls: { '48x48': 'https://avatar.example/old/48' } }
  };
  for (const [key, value] of Object.entries(before)) assert.notEqual(JSON.stringify(value), JSON.stringify(current[key]), key);
  f.saveLink(link => {
    link.jiraChecksum = 'checksum-before-the-upgrade';
    link.freshChecksum = 'checksum-before-the-upgrade';
    link.metadata!.jiraSnapshot!.customFields = { ...current, ...before };
  });

  for (const side of ['fresh', 'jira', 'fresh', 'jira'] as const) await f.poll(side);
  assert.deepEqual(f.jiraWrites.updates, []);
  assert.deepEqual(f.freshWrites, []);
  assert.deepEqual(f.db.getLogs(500, 0, 'FAILED'), []);
  // Both directions compared field by field (the stale checksums allow no shortcut) and found nothing to write.
  assert.equal(f.logs('No field changes for Freshworks ticket').length, 1);
  assert.equal(f.logs('No field changes for Jira issue').length, 1);
});

// --- Dates of a Freshservice date field that holds a time (JFSHD-206) ---

test('a day picked in Freshservice reaches Jira as that day, and a Jira day is stored as local midnight, without an echo', async t => {
  for (const [dateTimezone, picked, written] of [
    ['Europe/Copenhagen', '2026-12-16T23:00:00Z', '2026-12-19T23:00:00Z'],
    ['America/New_York', '2026-12-17T05:00:00Z', '2026-12-20T05:00:00Z']
  ]) {
    const f = fixture(t, { timedDue: { dateTimezone } });
    f.editFresh({ cf_due: picked });
    await f.poll('fresh');
    assert.deepEqual(f.jiraWrites.updates, [{ fields: { customfield_14: '2026-12-17' } }], dateTimezone);
    await f.pollAround();
    assert.equal(f.jiraWrites.updates.length, 1);
    assert.deepEqual(f.freshWrites, [], 'the day written to Jira is not copied back');

    f.editJira({ customfield_14: '2026-12-20' });
    await f.poll('jira');
    assert.deepEqual(f.freshWrites, [{ customFields: { cf_due: written } }], dateTimezone);
    await f.pollAround();
    assert.equal(f.freshWrites.length, 1);
    assert.equal(f.jiraWrites.updates.length, 1, 'the stored instant is not copied back');
    assert.equal(f.issue.fields.customfield_14, '2026-12-20');

    f.editJira({ customfield_14: null });
    await f.poll('jira');
    assert.equal(f.ticket.custom_fields.cf_due, null, 'clearing is unchanged');
  }
});

test('a time picked in Freshservice survives a Jira edit of another field', async t => {
  const f = fixture(t, { timedDue: { dateTimezone: 'Europe/Copenhagen' } });
  f.editFresh({ cf_due: '2026-12-17T23:30:00Z' });
  await f.poll('fresh');
  assert.equal(f.issue.fields.customfield_14, '2026-12-18');
  f.editJira({ customfield_13: 9 });
  await f.poll('jira');
  assert.deepEqual(f.freshWrites, [{ customFields: { cf_count: 9 } }]);
  assert.equal(f.ticket.custom_fields.cf_due, '2026-12-17T23:30:00Z');
});

test('a date set by the rule\'s resolve fields is the start of that day in the zone', async t => {
  const f = fixture(t, { timedDue: { dateTimezone: 'America/New_York' }, rule: {
    fieldMappings: MAPPINGS.filter(m => m.freshField !== 'cf_due'), freshResolveFields: [{ field: 'custom_fields.cf_due', value: '2026-12-31' }],
    statusMappings: [{ jiraStatus: 'To Do', freshStatus: 2 }, { jiraStatus: 'Done', freshStatus: 5 }] } });
  f.editJira({ status: { name: 'Done', statusCategory: { key: 'done' } } });
  await f.poll('jira');
  assert.deepEqual(f.freshWrites, [{ status: 5, customFields: { cf_due: '2026-12-31T05:00:00Z' } }]);
});

test('a time zone set later writes nothing by itself', async t => {
  const f = fixture(t, { timedDue: {} });
  f.editFresh({ cf_due: '2026-12-16T23:00:00Z' });
  await f.poll('fresh');
  assert.deepEqual(f.jiraWrites.updates, [{ fields: { customfield_14: '2026-12-16' } }], 'UTC without a time zone, as before');
  f.fresh.dateTimezone = 'Europe/Copenhagen';
  f.editFresh({ cf_count: 3 });
  await f.pollAround();
  assert.deepEqual(f.jiraWrites.updates.slice(1), [{ fields: { customfield_13: 3 } }]);
  assert.deepEqual(f.freshWrites, []);
  f.editFresh({ cf_due: '2026-12-17T23:00:00Z' });
  await f.poll('fresh');
  assert.deepEqual(f.jiraWrites.updates.slice(2), [{ fields: { customfield_14: '2026-12-18' } }], 'the next picked day uses the zone');
});

test('a day whose field catalogue cannot be read is not written as another day: the job fails before any write and retries', async t => {
  const f = fixture(t, { timedDue: { dateTimezone: 'Europe/Copenhagen' } });
  f.editJira({ customfield_14: '2026-12-20', customfield_13: 9 });
  f.fail.catalogue = 1;
  await assert.rejects(f.poll('jira'), /Freshworks is down/);
  assert.deepEqual(f.freshWrites, []);
  await f.poll('jira');
  assert.deepEqual(f.freshWrites, [{ customFields: { cf_count: 9, cf_due: '2026-12-19T23:00:00Z' } }]);
});
