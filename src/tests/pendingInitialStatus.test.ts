import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createSyncScenario } from './helpers/jiraFreshworks.js';
import type { FieldMapping, FreshTicket, IntegrationRule, JiraIssueFields, StatusMappingItem, SyncLink } from '../types/index.js';

/**
 * A Freshworks → Jira creation whose initial Jira status is still pending (JFSHD-217, Project Pitfalls §30): a Jira →
 * Freshworks run before the retry must not take what Jira gave the new issue (its default status, priority, assignee)
 * for a Jira change. A Jira user who really moves the issue meanwhile is still copied, once.
 */

const DEFAULT_ROWS: StatusMappingItem[] = [
  { jiraStatus: 'To Do', freshStatus: 2, isCreationDefault: true },
  { jiraStatus: 'In Progress', freshStatus: 3 },
  { jiraStatus: 'Done', freshStatus: 4 }
];
const CATEGORY: Record<string, string> = { 'To Do': 'new', Done: 'done' };
const jiraStatus = (name: string) => ({ id: `id-${name}`, name, statusCategory: { key: CATEGORY[name] ?? 'indeterminate' } });

interface Options {
  rule?: Partial<IntegrationRule>;
  /** The ticket's status when it is created; Closed by default. */
  ticketStatus?: number;
  ticketPriority?: number;
  description?: string;
  /** The assignee Jira gives a new issue (a project's default assignee). */
  defaultAssignee?: string;
}

/** A ticket not yet in Jira, a project whose new issues start in To Do, and switches for the failures of a creation. */
function harness(t: TestContext, options: Options = {}) {
  const s = createSyncScenario('freshservice', 'Incident');
  t.after(() => s.db.close());
  s.db.saveIntegration({ ...s.rule, ...s.ids, statusMappings: structuredClone(DEFAULT_ROWS), ...options.rule });
  const jira = s.engine.getClients(s.rule.id)!.jiraClient;
  // A Freshworks-origin creation reads no screen metadata here.
  Object.assign(jira, { getEditMeta: undefined, getCreateFieldMeta: undefined, getAttachmentMediaId: async () => 'b1a2c3d4-0000-4000-8000-000000000001' });
  const failing = { transition: false, readback: false, finalReadback: false, images: false };
  // Embedded images (media nodes, read back from Jira) instead of omitted ones, and what happens while they are transferred.
  const images = { embedded: false, during: () => {} };
  const transitions: string[] = [];
  const puts: Record<string, unknown>[] = [];
  let tick = 0;
  const stamp = () => new Date(Date.UTC(2026, 1, 1, 0, 0, ++tick)).toISOString();
  const move = (name: string) => Object.assign(s.issue.fields, { status: jiraStatus(name), updated: stamp() });

  let descriptionUpdates = 0;
  const { createIssue, getIssue, updateIssue } = jira;
  jira.updateIssue = async (key, fields, description) => {
    if (description !== undefined) descriptionUpdates++;
    return updateIssue(key, fields, description);
  };
  jira.createIssue = async params => {
    const created = await createIssue(params);
    move('To Do');
    if (options.defaultAssignee) s.issue.fields.assignee = { accountId: options.defaultAssignee } as JiraIssueFields['assignee'];
    return created;
  };
  jira.getIssue = async key => {
    if (failing.readback || (failing.finalReadback && descriptionUpdates + transitions.length > 0)) throw Object.assign(new Error('Jira read unavailable'), { response: { status: 503 } });
    return getIssue(key);
  };
  jira.transitionIssueToStatus = async (_key, name) => {
    if (failing.transition) throw Object.assign(new Error('Jira unavailable'), { response: { status: 500 } });
    if (s.issue.fields.status?.name === name) return false;
    transitions.push(name);
    move(name);
    return true;
  };
  (s.engine as any).inlineImageService.processFreshHtmlImagesForJira = async (html: string) => {
    if (failing.images) throw new Error('download failed');
    images.during();
    if (images.embedded) return { transformedHtml: '<p>Body</p><p>[Image: a.png]</p>', downloadedCount: 1, omitted: [], media: [{ filename: 'a.png', jiraAttachmentId: '900' }], tiedCount: 0 };
    return { transformedHtml: html.replace(/<img[^>]*>/g, '[Image omitted]'), downloadedCount: 0, omitted: ['image'], media: [], tiedCount: 0 };
  };
  const transport = (s.fresh as any).client;
  const put = transport.put;
  transport.put = async (url: string, body: Record<string, unknown>) => { puts.push(structuredClone(body)); return put(url, body); };

  s.ticket = { id: 42, type: 'Incident', group_id: 23, subject: 'Subject', description: options.description ?? '<p>Body</p>', status: options.ticketStatus ?? 5,
    priority: options.ticketPriority ?? 2, category: 'Software', responder_id: null, custom_fields: {}, updated_at: stamp() } as unknown as FreshTicket;

  const h = {
    s, failing, images, transitions, puts, move,
    fromJira: () => s.engine.handleJiraEvent({ integrationId: s.rule.id, issue: structuredClone(s.issue) }),
    fromFresh: () => s.engine.handleFreshEvent({ integrationId: s.rule.id, ticket: { id: 42 }, triggerSource: 'POLLING' }),
    setTicketStatus: (status: number) => { s.ticket = { ...s.ticket, status, updated_at: stamp() }; },
    link: (): SyncLink => s.db.getSyncLinksByIntegration(s.rule.id)[0],
    state: () => [s.issue.fields.status?.name, s.ticket.status],
    skips: () => s.db.getLogs(500).filter(entry => entry.status === 'SKIPPED' && /left unchanged: /.test(entry.message)).map(entry => entry.message),
    /** The creation up to its initial transition, which fails: the issue exists in To Do, the link waits for the retry. */
    createWithoutInitialStatus: async () => {
      failing.transition = true;
      await assert.rejects(h.fromFresh(), /Jira unavailable/);
      failing.transition = false;
      assert.equal(h.link().metadata?.pendingPostCreate, true);
      assert.deepEqual(h.state(), ['To Do', options.ticketStatus ?? 5]);
    },
    /** Two more polls of each side write nothing. */
    assertStable: async () => {
      const before = [transitions.length, puts.length, ...h.state()];
      for (let round = 0; round < 2; round++) { await h.fromJira(); await h.fromFresh(); }
      assert.deepEqual([transitions.length, puts.length, ...h.state()], before, 'later polls write nothing');
    }
  };
  return h;
}

/** Closed (5) and Resolved (4) both mean Done in Jira, and Done means Resolved in Freshworks: an echo of Done is visible as 4. */
const ONE_WAY_STATUS: FieldMapping[] = [
  { jiraField: 'status.name', freshField: 'status', direction: 'FRESH_TO_JIRA', valueMapping: [{ from: 'To Do', to: '2' }, { from: 'In Progress', to: '3' }, { from: 'Done', to: '4' }, { from: 'Done', to: '5' }] },
  { jiraField: 'status.name', freshField: 'status', direction: 'JIRA_TO_FRESH', valueMapping: [{ from: 'To Do', to: '2' }, { from: 'In Progress', to: '3' }, { from: 'Done', to: '4' }] }
];

/** The default assignee `lead` is agent 77 in Freshworks. */
const LEAD = { autoMapByEmail: false, userMappings: [{ jiraAccountId: 'lead', freshUserId: 77 }] } as IntegrationRule['userSync'];
const IMAGE = '<p>Body</p><img src="https://files.invalid/a.png">';

const RULES: Array<[string, Partial<IntegrationRule>]> = [
  ['the default status rows', {}],
  ['no status rows', { statusMappings: [] }],
  ['JIRA_WINS', { conflictResolution: 'JIRA_WINS' }],
  ['FRESH_WINS', { conflictResolution: 'FRESH_WINS' }],
  ['the status mapped by field mappings', { fieldMappings: ONE_WAY_STATUS }]
];
for (const [name, rule] of RULES) {
  for (const order of ['Jira run before the retry', 'retry before the Jira run'] as const) {
    test(`a Closed ticket stays Closed and its issue ends in Done (${name}, ${order})`, async t => {
      const h = harness(t, { rule });
      await h.createWithoutInitialStatus();
      assert.equal(h.link().metadata?.jiraSnapshot?.status, 'To Do', 'the baseline is the status Jira gave the issue');

      if (order === 'Jira run before the retry') {
        await h.fromJira();
        assert.deepEqual(h.state(), ['To Do', 5]);
        assert.equal(h.link().metadata?.pendingPostCreate, true, 'the initial status is still to be applied');
        assert.equal(h.link().metadata?.unsyncedStatus, undefined);
        await h.fromFresh();
      } else {
        await h.fromFresh();
        await h.fromJira();
      }
      assert.deepEqual(h.state(), ['Done', 5]);
      assert.deepEqual([h.transitions, h.puts], [['Done'], []], 'one transition, no Freshworks write');
      assert.equal(h.link().metadata?.pendingPostCreate, undefined);
      assert.deepEqual(h.skips(), []);
      await h.assertStable();
    });
  }
}

for (const readback of [true, false]) {
  for (const order of ['Jira run', 'retry'] as const) {
    test(`a default assignee Jira gave the issue is not assigned to the ticket (readback ${readback ? 'recorded' : 'failed'}, ${order} first)`, async t => {
      const h = harness(t, { defaultAssignee: 'lead', rule: { userSync: LEAD } });
      h.failing.readback = !readback;
      await h.createWithoutInitialStatus();
      h.failing.readback = false;
      if (order === 'Jira run') await h.fromJira();
      await h.fromFresh();
      await h.fromJira();
      assert.deepEqual([h.state(), h.puts, h.s.ticket.responder_id], [['Done', 5], [], null]);
      await h.assertStable();
    });
  }
}

for (const readback of [true, false]) {
  test(`a default priority Jira gave the issue is not copied when the ticket's mapped field is empty (readback ${readback ? 'recorded' : 'failed'})`, async t => {
    const h = harness(t, { ticketPriority: 4, rule: { fieldMappings: [{ jiraField: 'priority', freshField: 'custom_fields.severity', direction: 'FRESH_TO_JIRA' }] } });
    h.failing.readback = !readback;
    await h.createWithoutInitialStatus();
    h.failing.readback = false;
    await h.fromJira();
    assert.deepEqual([h.s.issue.fields.priority?.name, h.s.ticket.priority, h.puts], ['Medium', 4, []]);
    await h.fromFresh();
    await h.assertStable();
  });
}

for (const jiraField of ['status.id', 'status.statusCategory.key']) {
  test(`a mapping that reads ${jiraField} does not copy the pending status`, async t => {
    const values = jiraField === 'status.id' ? ['id-To Do', 'id-Done'] : ['new', 'done'];
    const h = harness(t, { rule: { fieldMappings: [ONE_WAY_STATUS[0],
      { jiraField, freshField: 'status', direction: 'JIRA_TO_FRESH', valueMapping: [{ from: values[0], to: '2' }, { from: values[1], to: '4' }] }] } });
    await h.createWithoutInitialStatus();
    await h.fromJira();
    await h.fromFresh();
    await h.fromJira();
    assert.deepEqual([h.state(), h.puts], [['Done', 5], []]);
    await h.assertStable();
  });
}

test('a creation whose last readback fails keeps what the first one recorded', async t => {
  const h = harness(t, { defaultAssignee: 'lead', rule: { userSync: LEAD } });
  h.failing.finalReadback = true;
  await h.fromFresh();
  h.failing.finalReadback = false;
  assert.equal(h.link().metadata?.jiraSnapshot?.assignee, 'lead');
  await h.fromJira();
  assert.deepEqual([h.state(), h.puts], [['Done', 5], []]);
  await h.assertStable();
});

test('a ticket in a status without a Jira status is not reopened after a creation whose readback failed', async t => {
  const h = harness(t, { ticketStatus: 6, defaultAssignee: 'lead', rule: { userSync: LEAD } });
  h.failing.readback = true;
  await h.fromFresh();
  h.failing.readback = false;
  assert.equal(h.link().metadata?.jiraSnapshot?.status, undefined);
  await h.fromJira();
  assert.deepEqual([h.state(), h.puts], [['To Do', 6], []]);
  assert.deepEqual(h.link().metadata?.unsyncedStatus, { side: 'FRESH', status: 6 });
  h.move('In Progress');
  await h.fromJira();
  assert.deepEqual([h.state(), h.puts], [['In Progress', 3], [{ status: 3 }]], 'a real Jira move is still copied');
  await h.assertStable();
});

test('a custom-field mirror of the Jira status never shows the pending status and gets the final one once', async t => {
  const h = harness(t, { rule: { fieldMappings: [{ jiraField: 'status.name', freshField: 'custom_fields.cf_state', direction: 'JIRA_TO_FRESH' }] } });
  await h.createWithoutInitialStatus();
  await h.fromJira();
  assert.deepEqual(h.puts, []);
  await h.fromFresh();
  await h.fromJira();
  assert.deepEqual(h.puts, [{ custom_fields: { cf_state: 'Done' } }]);
  assert.deepEqual(h.state(), ['Done', 5]);
  await h.assertStable();
});

test('a Jira user who moves the issue before the retry is copied once, and the retry does not move it back', async t => {
  // In Review and In Progress both map to 3, which maps back to In Progress: a resume would undo the user's move.
  const h = harness(t, { rule: { statusMappings: [...DEFAULT_ROWS, { jiraStatus: 'In Review', freshStatus: 3 }] } });
  await h.createWithoutInitialStatus();
  h.move('In Review');
  await h.fromJira();
  assert.deepEqual(h.puts, [{ status: 3 }]);
  assert.equal(h.link().metadata?.pendingPostCreate, undefined);
  await h.fromFresh();
  assert.deepEqual([h.state(), h.transitions], [['In Review', 3], []]);
  await h.assertStable();
});

test('a Jira user who moves the issue after a Jira run of the pending pair is copied once too', async t => {
  const h = harness(t);
  await h.createWithoutInitialStatus();
  await h.fromJira();
  assert.deepEqual(h.puts, []);
  h.move('In Progress');
  await h.fromJira();
  await h.fromFresh();
  assert.deepEqual([h.state(), h.puts, h.transitions], [['In Progress', 3], [{ status: 3 }], []]);
  await h.assertStable();
});

test('a Jira move that is not copied (no status row) leaves the initial status to the retry', async t => {
  const h = harness(t);
  await h.createWithoutInitialStatus();
  h.move('Blocked');
  await h.fromJira();
  assert.deepEqual([h.state(), h.puts, h.skips().length], [['Blocked', 5], [], 1]);
  assert.equal(h.link().metadata?.pendingPostCreate, true);
  await h.fromFresh();
  assert.deepEqual([h.state(), h.transitions], [['Done', 5], ['Done']]);
  await h.assertStable();
});

test('a retry that runs before the Jira user\'s move was copied applies the initial status, without an echo', async t => {
  const h = harness(t);
  await h.createWithoutInitialStatus();
  h.move('In Progress');
  await h.fromFresh();
  await h.fromJira();
  assert.deepEqual([h.state(), h.puts], [['Done', 5], []]);
  await h.assertStable();
});

for (const rule of [{}, { fieldMappings: [...ONE_WAY_STATUS, { jiraField: 'status.name', freshField: 'custom_fields.cf_state', direction: 'JIRA_TO_FRESH' } as FieldMapping] }]) {
  test(`without a recorded status (the readback failed) the status is held, not copied, and a later move is copied once (${'fieldMappings' in rule ? 'field mappings' : 'status rows'})`, async t => {
    const h = harness(t, { rule });
    h.failing.readback = true;
    await h.createWithoutInitialStatus();
    h.failing.readback = false;
    assert.equal(h.link().metadata?.jiraSnapshot?.status, undefined);

    await h.fromJira();
    assert.deepEqual([h.state(), h.puts, h.skips()], [['To Do', 5], [], []]);
    assert.equal(h.link().metadata?.pendingPostCreate, true);
    assert.equal(h.link().metadata?.jiraSnapshot?.status, 'To Do', 'the status seen now is the baseline');

    h.move('In Progress');
    await h.fromJira();
    assert.equal(h.s.ticket.status, 3);
    assert.equal(h.puts.length, 1);
    await h.fromFresh();
    assert.deepEqual([h.state(), h.transitions], [['In Progress', 3], []]);
    await h.assertStable();
  });
}

for (const readback of [true, false]) {
  test(`a ticket moved to a status without a Jira status before the retry keeps it (readback ${readback ? 'recorded' : 'failed'})`, async t => {
    const h = harness(t);
    h.failing.readback = !readback;
    await h.createWithoutInitialStatus();
    h.failing.readback = false;
    h.setTicketStatus(6);
    await h.fromFresh();
    assert.equal(h.link().metadata?.pendingPostCreate, undefined);
    assert.equal(h.link().metadata?.jiraSnapshot?.status, 'To Do');
    await h.fromJira();
    assert.deepEqual([h.state(), h.puts, h.transitions], [['To Do', 6], [], []]);
    await h.assertStable();
  });
}

for (const embedded of [true, false]) {
  for (const when of ['during', 'after'] as const) {
    test(`a Jira move made ${when} the transfer of ${embedded ? 'embedded' : 'omitted'} description images is copied, not undone`, async t => {
      const h = harness(t, { description: IMAGE, rule: { syncInlineImages: true } });
      h.images.embedded = embedded;
      if (when === 'during') h.images.during = () => h.move('In Progress');
      h.failing.transition = true;
      await assert.rejects(h.fromFresh(), /Jira unavailable/);
      h.failing.transition = false;
      assert.equal(/"mediaSingle"/.test(JSON.stringify(h.s.issue.fields.description)), embedded, 'the description Jira holds');
      assert.equal(h.link().metadata?.pendingJiraDescription, undefined);
      assert.equal(h.link().metadata?.jiraSnapshot?.status, 'To Do', 'the baseline is still what Jira gave the issue');
      if (when === 'after') h.move('In Progress');
      await h.fromJira();
      await h.fromFresh();
      assert.deepEqual([h.state(), h.puts, h.transitions], [['In Progress', 3], [{ status: 3 }], []]);
      await h.assertStable();
    });
  }
}

for (const when of ['during the transfer of embedded images', 'after a failed transfer'] as const) {
  test(`a Jira move of the issue of a ticket without a Jira status is copied once when made ${when}`, async t => {
    const h = harness(t, { ticketStatus: 6, description: IMAGE, rule: { syncInlineImages: true } });
    h.images.embedded = true;
    if (when === 'after a failed transfer') {
      h.failing.images = true;
      await assert.rejects(h.fromFresh(), /Failed to transfer Freshworks description images/);
      h.failing.images = false;
      h.move('In Progress');
    } else h.images.during = () => h.move('In Progress');
    await h.fromFresh();
    await h.fromJira();
    assert.deepEqual([h.state(), h.puts], [['In Progress', 3], [{ status: 3 }]]);
    await h.assertStable();
  });
}

test('a ticket in a status without a Jira status keeps it when only the readback after its description images fails', async t => {
  // Without status rows no marker holds the ticket's status: only the baseline does.
  const h = harness(t, { ticketStatus: 6, defaultAssignee: 'lead', description: IMAGE, rule: { syncInlineImages: true, userSync: LEAD, statusMappings: [] } });
  h.failing.finalReadback = true;
  await h.fromFresh();
  h.failing.finalReadback = false;
  await h.fromJira();
  assert.deepEqual([h.state(), h.puts], [['To Do', 6], []]);
  await h.assertStable();
});

for (const ticketStatus of [5, 6]) {
  for (const readback of [true, false]) {
    test(`a description image that fails first does not reopen a ticket in ${ticketStatus} once it is repaired (readback ${readback ? 'recorded' : 'failed'})`, async t => {
      const h = harness(t, { ticketStatus, description: IMAGE, rule: { syncInlineImages: true } });
      h.failing.images = true;
      h.failing.readback = !readback;
      await assert.rejects(h.fromFresh(), /Failed to transfer Freshworks description images/);
      h.failing.images = h.failing.readback = false;
      await assert.rejects(h.fromJira(), /awaiting Jira description image recovery/);
      // Repairs the description only; the initial status waits for the next Freshworks run.
      await h.fromFresh();
      assert.equal(h.link().metadata?.pendingJiraDescription, undefined);
      await h.fromJira();
      assert.deepEqual([h.state(), h.puts], [['To Do', ticketStatus], []]);
      await h.fromFresh();
      assert.deepEqual([h.state(), h.puts], [[ticketStatus === 5 ? 'Done' : 'To Do', ticketStatus], []]);
      await h.assertStable();
    });
  }
}
