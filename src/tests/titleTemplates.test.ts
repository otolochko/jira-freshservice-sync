import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { descriptionToAdf } from '../services/jira/adfHelper.js';
import { buildFreshToJiraCreateInput, resolveFreshToJiraValues } from '../services/sync/ruleMapping.js';
import { saveConnectedIntegration } from './helpers/connections.js';
import type { ConflictResolution, FreshTicket, IntegrationRule, TitleTemplates } from '../types/index.js';

/**
 * Title templates (JFSHD-110): the creation affix is rendered only when a record is created, and stripped (anchored to
 * the pair's own id) whenever the templated title is read for an update of the other side, so pairs converge.
 */

const TEMPLATES: TitleTemplates = { freshSubject: '[{{jiraKey}}] {{summary}}', jiraSummary: '[FS-#{{freshId}}] {{subject}}' };
const POLICIES: ConflictResolution[] = ['LAST_WINS', 'JIRA_WINS', 'FRESH_WINS'];

function rule(titleTemplates: TitleTemplates | undefined, conflictResolution: ConflictResolution): IntegrationRule {
  return {
    id: 'r', name: 'R', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution,
    fieldMappings: [], statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }], priorityMappings: [{ jiraPriority: 'Medium', freshPriority: 2 }],
    userSync: { autoMapByEmail: false, userMappings: [] }, issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: false, syncAttachments: false, syncInternalNotes: false, syncInlineImages: false, pairingCommentEnabled: false,
    titleTemplates, createdAt: '', updatedAt: ''
  } as IntegrationRule;
}

/**
 * A bidirectional pair whose first record is `start` (Jira P-1 or Freshworks ticket #7, titled `title`); the handler
 * creates its counterpart (ticket #42 or issue P-50). `writes` collects every title written by an update.
 */
async function pair(t: TestContext, options: { templates?: TitleTemplates; policy?: ConflictResolution; start: 'JIRA' | 'FRESH'; title?: string }) {
  const db = new AppDatabase(':memory:');
  t.after(() => {
    assert.deepEqual(db.getLogs(100, 0, 'FAILED').map(log => log.message), [], 'no handler run failed');
    db.close();
  });
  const ids = saveConnectedIntegration(db, rule(options.templates, options.policy ?? 'LAST_WINS'));
  let clock = 0;
  const stamp = () => new Date(Date.UTC(2026, 0, 1, 0, 0, ++clock)).toISOString();
  const title = options.title ?? 'Hello';
  const newIssue = (id: string, key: string, summary: string, description: string): any => ({ id, key, fields: { project: { key: 'P' }, issuetype: { name: 'Task' },
    summary, description: descriptionToAdf(description), status: { name: 'Open' }, priority: { name: 'Medium' }, assignee: null, updated: stamp() } });
  const newTicket = (id: number, subject: string, description: string): FreshTicket =>
    ({ id, subject, description, status: 2, priority: 2, responder_id: null, custom_fields: {}, updated_at: stamp() }) as FreshTicket;
  let issue: any = options.start === 'JIRA' ? newIssue('1', 'P-1', title, '<p>Body</p>') : undefined;
  let ticket: any = options.start === 'FRESH' ? newTicket(7, title, '<p>Body</p>') : undefined;
  const created = { jira: [] as string[], fresh: [] as string[] };
  const writes = { jira: [] as string[], fresh: [] as string[] };
  const jiraClient: any = {
    createIssue: async (params: any) => {
      created.jira.push(params.summary);
      issue = newIssue('501', 'P-50', params.summary, params.description ?? '');
      return { id: '501', key: 'P-50' };
    },
    getIssue: async () => structuredClone(issue),
    transitionIssueToStatus: async (_key: string, name: string) => { issue.fields.status = { name }; issue.fields.updated = stamp(); return true; },
    validateFieldsAgainstEditMeta: async (_key: string, fields: any) => ({ validFields: fields, droppedFields: [] }),
    updateIssue: async (_key: string, fields: any, description?: any) => {
      if (fields.summary !== undefined) { writes.jira.push(fields.summary); issue.fields.summary = fields.summary; }
      if (fields.description !== undefined) issue.fields.description = fields.description;
      else if (description !== undefined) issue.fields.description = typeof description === 'string' ? descriptionToAdf(description) : description;
      issue.fields.updated = stamp();
    }
  };
  const freshClient: any = {
    createTicket: async (params: any) => {
      created.fresh.push(params.subject);
      ticket = newTicket(42, params.subject, params.description);
      return structuredClone(ticket);
    },
    getTicket: async () => structuredClone(ticket),
    updateTicket: async (_id: number, payload: any) => {
      if (payload.subject !== undefined) { writes.fresh.push(payload.subject); ticket.subject = payload.subject; }
      for (const key of ['description', 'status', 'priority'] as const) if (payload[key] !== undefined) ticket[key] = payload[key];
      ticket.updated_at = stamp();
      return structuredClone(ticket);
    }
  };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.getClients = () => ({ jiraClient, freshClient, ...ids });
  const fromJira = () => engine.handleJiraEvent({ integrationId: 'r', issue: structuredClone(issue) });
  const fromFresh = () => engine.handleFreshEvent({ integrationId: 'r', ticket: structuredClone(ticket) });
  await (options.start === 'JIRA' ? fromJira() : fromFresh());
  return {
    db, ids, created, writes, fromJira, fromFresh,
    issue: () => issue, ticket: () => ticket,
    editJira: (summary: string) => { issue.fields.summary = summary; issue.fields.updated = stamp(); },
    editFresh: (subject: string) => { ticket.subject = subject; ticket.updated_at = stamp(); },
    /** Polls both sides `rounds` times (A -> B, B -> A, ...), starting with the side that changed last. */
    rounds: async (first: 'JIRA' | 'FRESH', count = 3) => {
      for (let i = 0; i < count; i++) await ((i % 2 === 0) === (first === 'JIRA') ? fromJira() : fromFresh());
    }
  };
}

test('create renders the title template in both directions and the target snapshot holds the stored title', async t => {
  const toFresh = await pair(t, { templates: TEMPLATES, start: 'JIRA' });
  assert.deepEqual(toFresh.created.fresh, ['[P-1] Hello']);
  assert.equal(toFresh.db.getSyncLinkByJiraKey(toFresh.ids.jiraConnectionId, 'P-1')!.metadata?.freshSnapshot?.summary, '[P-1] Hello');

  const toJira = await pair(t, { templates: TEMPLATES, start: 'FRESH' });
  assert.deepEqual(toJira.created.jira, ['[FS-#7] Hello']);
  const link = toJira.db.getSyncLinkByFreshId(toJira.ids.freshConnectionId, 7)!;
  assert.equal(link.metadata?.jiraSnapshot?.summary, '[FS-#7] Hello');
  assert.equal(link.metadata?.jiraSnapshot?.customFields?.summary, undefined);
});

test('after a templated create, rounds A -> B, B -> A, A -> B write no title under every conflict policy', async t => {
  for (const policy of POLICIES) {
    for (const start of ['JIRA', 'FRESH'] as const) {
      const p = await pair(t, { templates: TEMPLATES, policy, start });
      await p.rounds(start === 'JIRA' ? 'FRESH' : 'JIRA');
      await p.rounds(start);
      assert.deepEqual(p.writes, { jira: [], fresh: [] }, `${policy} from ${start}`);
    }
  }
});

test('an edit of the prefixed target title syncs back without the affix, then converges', async t => {
  // Freshworks subject "[P-1] Hello" edited to "[P-1] Changed": Jira gets "Changed".
  const toFresh = await pair(t, { templates: TEMPLATES, start: 'JIRA' });
  toFresh.editFresh('[P-1] Changed');
  await toFresh.rounds('FRESH', 4);
  assert.deepEqual(toFresh.writes, { jira: ['Changed'], fresh: [] });
  assert.equal(toFresh.issue().fields.summary, 'Changed');

  // Jira summary "[FS-#7] Hello" edited to "[FS-#7] Changed": Freshworks gets "Changed".
  const toJira = await pair(t, { templates: TEMPLATES, start: 'FRESH' });
  toJira.editJira('[FS-#7] Changed');
  await toJira.rounds('JIRA', 4);
  assert.deepEqual(toJira.writes, { jira: [], fresh: ['Changed'] });
  assert.equal(toJira.ticket().subject, 'Changed');
});

test('a later source edit writes the plain title (the affix is create-only)', async t => {
  const toFresh = await pair(t, { templates: TEMPLATES, start: 'JIRA' });
  toFresh.editJira('New title');
  await toFresh.rounds('JIRA', 4);
  assert.deepEqual(toFresh.writes, { jira: [], fresh: ['New title'] });

  const toJira = await pair(t, { templates: TEMPLATES, start: 'FRESH' });
  toJira.editFresh('New title');
  await toJira.rounds('FRESH', 4);
  assert.deepEqual(toJira.writes, { jira: ['New title'], fresh: [] });
});

test('a title that only looks like another record\'s affix is copied unchanged', async t => {
  const toFresh = await pair(t, { templates: TEMPLATES, start: 'JIRA' });
  toFresh.editFresh('[P-2] Other');
  await toFresh.rounds('FRESH', 3);
  assert.deepEqual(toFresh.writes, { jira: ['[P-2] Other'], fresh: [] });

  const toJira = await pair(t, { templates: TEMPLATES, start: 'FRESH' });
  toJira.editJira('[FS-#8] Other');
  await toJira.rounds('JIRA', 3);
  assert.deepEqual(toJira.writes, { jira: [], fresh: ['[FS-#8] Other'] });
});

test('a Jira summary longer than 255 characters after rendering is capped, keeping the affix, and converges', async t => {
  const long = 'x'.repeat(300);
  const p = await pair(t, { templates: TEMPLATES, start: 'FRESH', title: long });
  assert.equal(p.created.jira[0], `[FS-#7] ${'x'.repeat(255 - '[FS-#7] '.length)}`);
  assert.equal(p.created.jira[0].length, 255);
  await p.rounds('JIRA');
  assert.deepEqual(p.writes, { jira: [], fresh: [] });

  // The shared builder used by the handler and the rule preview.
  const integration = rule(TEMPLATES, 'LAST_WINS');
  const built = buildFreshToJiraCreateInput(integration, 7, long, '', await resolveFreshToJiraValues(integration, { id: 7, subject: long } as FreshTicket, true));
  assert.equal(built.createSummary, p.created.jira[0]);
});

test('a rule without title templates creates and copies titles exactly as before', async t => {
  const toFresh = await pair(t, { start: 'JIRA' });
  assert.deepEqual(toFresh.created.fresh, ['Hello']);
  toFresh.editFresh('[P-1] Changed');
  await toFresh.rounds('FRESH', 3);
  assert.deepEqual(toFresh.writes, { jira: ['[P-1] Changed'], fresh: [] });

  const toJira = await pair(t, { start: 'FRESH' });
  assert.deepEqual(toJira.created.jira, ['Hello']);
  toJira.editJira('[FS-#7] Changed');
  await toJira.rounds('JIRA', 3);
  assert.deepEqual(toJira.writes, { jira: [], fresh: ['[FS-#7] Changed'] });
});
