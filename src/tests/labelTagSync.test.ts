import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { AppDatabase } from '../db/database.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { descriptionToAdf } from '../services/jira/adfHelper.js';
import { saveConnectedIntegration } from './helpers/connections.js';
import type { ConflictResolution, FieldMapping, FreshTicket, IntegrationRule, LabelTagFilter, SyncDirection } from '../types/index.js';

/**
 * Jira labels <-> Freshworks tags (JFSHD-110): the rule's label/tag filter applies to the source items of each
 * direction, and an update applies only the managed difference since the last sync to the target's current list, so
 * items the target holds that never came from the source stay. Nothing echoes back.
 */

const POLICIES: ConflictResolution[] = ['LAST_WINS', 'JIRA_WINS', 'FRESH_WINS'];
const ESCALATION: LabelTagFilter = { mode: 'DENY', patterns: ['*-escalation'] };

function rule(options: { filter?: LabelTagFilter; policy?: ConflictResolution; direction?: SyncDirection; mappingDirection?: SyncDirection; fieldMappings?: FieldMapping[] }): IntegrationRule {
  return {
    id: 'r', name: 'R', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: options.direction ?? 'BIDIRECTIONAL',
    conflictResolution: options.policy ?? 'LAST_WINS',
    fieldMappings: options.fieldMappings ?? [{ jiraField: 'labels', freshField: 'tags', direction: options.mappingDirection ?? 'BIDIRECTIONAL' }],
    statusMappings: [{ jiraStatus: 'Open', freshStatus: 2 }], priorityMappings: [{ jiraPriority: 'Medium', freshPriority: 2 }],
    userSync: { autoMapByEmail: false, userMappings: [] }, issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: false, syncAttachments: false, syncInternalNotes: false, syncInlineImages: false, pairingCommentEnabled: false,
    labelTagFilter: options.filter, createdAt: '', updatedAt: ''
  } as IntegrationRule;
}

/**
 * A pair whose first record is `start` (Jira P-1 with `items` as labels, or Freshworks ticket #7 with `items` as tags);
 * the handler creates its counterpart. `writes` collects every label/tag list written by an update. With `labelsScreen`
 * the Jira screens describe `labels`, so Freshworks -> Jira values are shaped (a tag with a space leaves labels out).
 */
async function pair(t: TestContext, options: Parameters<typeof rule>[0] & { start: 'JIRA' | 'FRESH'; items: string[]; labelsScreen?: boolean }) {
  const db = new AppDatabase(':memory:');
  t.after(() => {
    assert.deepEqual(db.getLogs(100, 0, 'FAILED').map(log => log.message), [], 'no handler run failed');
    db.close();
  });
  let integration = rule(options);
  const ids = saveConnectedIntegration(db, integration);
  let clock = 0;
  const stamp = () => new Date(Date.UTC(2026, 0, 1, 0, 0, ++clock)).toISOString();
  const newIssue = (id: string, key: string, labels: string[]): any => ({ id, key, fields: { project: { key: 'P' }, issuetype: { name: 'Task' },
    summary: 'Hello', description: descriptionToAdf('<p>Body</p>'), status: { name: 'Open' }, priority: { name: 'Medium' }, assignee: null,
    labels, updated: stamp() } });
  const newTicket = (id: number, tags: string[]): FreshTicket =>
    ({ id, subject: 'Hello', description: '<p>Body</p>', status: 2, priority: 2, responder_id: null, custom_fields: {}, tags, updated_at: stamp() }) as FreshTicket;
  let issue: any = options.start === 'JIRA' ? newIssue('1', 'P-1', [...options.items]) : undefined;
  let ticket: any = options.start === 'FRESH' ? newTicket(7, [...options.items]) : undefined;
  const created = { jira: [] as string[][], fresh: [] as string[][] };
  const writes = { jira: [] as string[][], fresh: [] as string[][] };
  const jiraClient: any = {
    createIssue: async (params: any) => {
      created.jira.push(params.customFields?.labels);
      issue = newIssue('501', 'P-50', params.customFields?.labels ?? []);
      return { id: '501', key: 'P-50' };
    },
    getIssue: async () => structuredClone(issue),
    ...(options.labelsScreen ? {
      getEditMeta: async () => ({ labels: { name: 'Labels', schema: { type: 'array', items: 'string', system: 'labels' } } }),
      getCreateFieldMeta: async () => ({ labels: { name: 'Labels', schema: { type: 'array', items: 'string', system: 'labels' } } })
    } : {}),
    transitionIssueToStatus: async (_key: string, name: string) => { issue.fields.status = { name }; issue.fields.updated = stamp(); return true; },
    validateFieldsAgainstEditMeta: async (_key: string, fields: any) => ({ validFields: fields, droppedFields: [] }),
    updateIssue: async (_key: string, fields: any, description?: any) => {
      if (fields.labels !== undefined) { writes.jira.push(fields.labels); issue.fields.labels = fields.labels; }
      if (fields.summary !== undefined) issue.fields.summary = fields.summary;
      if (description !== undefined) issue.fields.description = typeof description === 'string' ? descriptionToAdf(description) : description;
      issue.fields.updated = stamp();
    }
  };
  const freshClient: any = {
    createTicket: async (params: any) => {
      created.fresh.push(params.standardFields?.tags);
      ticket = newTicket(42, params.standardFields?.tags ?? []);
      return structuredClone(ticket);
    },
    getTicket: async () => structuredClone(ticket),
    updateTicket: async (_id: number, payload: any) => {
      if (payload.tags !== undefined) { writes.fresh.push(payload.tags); ticket.tags = payload.tags; }
      for (const key of ['subject', 'description', 'status', 'priority'] as const) if (payload[key] !== undefined) ticket[key] = payload[key];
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
    db, created, writes, fromJira, fromFresh,
    labels: (): string[] => issue.fields.labels,
    tags: (): string[] => ticket.tags,
    setLabels: (labels: string[]) => { issue.fields.labels = labels; issue.fields.updated = stamp(); },
    setTags: (tags: string[]) => { ticket.tags = tags; ticket.updated_at = stamp(); },
    setFilter: (filter: LabelTagFilter | undefined) => { integration = { ...integration, labelTagFilter: filter }; db.saveIntegration({ ...integration, ...ids }); },
    clearWrites: () => { writes.jira.length = 0; writes.fresh.length = 0; },
    /** Polls both sides `count` times (A -> B, B -> A, ...), starting with `first`. */
    rounds: async (first: 'JIRA' | 'FRESH', count = 3) => {
      for (let i = 0; i < count; i++) await ((i % 2 === 0) === (first === 'JIRA') ? fromJira() : fromFresh());
    }
  };
}

test('a Jira label change keeps the tags only the Freshworks ticket holds (one-way and bidirectional)', async t => {
  const cases: Array<Parameters<typeof rule>[0] & { name: string }> = [
    { name: 'one-way rule', direction: 'JIRA_TO_FRESH' },
    { name: 'one-way mapping', mappingDirection: 'JIRA_TO_FRESH' },
    { name: 'bidirectional, JIRA_WINS', policy: 'JIRA_WINS' }
  ];
  for (const options of cases) {
    const p = await pair(t, { ...options, start: 'JIRA', items: ['a'] });
    assert.deepEqual(p.created.fresh, [['a']], options.name);
    p.setTags(['a', 'x']);
    p.setLabels(['a', 'b']);
    await p.fromJira();
    assert.deepEqual(p.tags(), ['a', 'x', 'b'], options.name);

    // Removing a label removes its tag; the unmanaged one stays.
    p.setLabels(['b']);
    await p.fromJira();
    assert.deepEqual(p.tags(), ['x', 'b'], options.name);
    assert.deepEqual(p.writes.fresh, [['a', 'x', 'b'], ['x', 'b']], options.name);
    p.clearWrites();
    await p.rounds('FRESH', 4);
    assert.deepEqual(p.writes, { jira: [], fresh: [] }, `${options.name}: quiet afterwards`);
    assert.deepEqual(p.labels(), ['b'], `${options.name}: the Freshworks-only tag never reached Jira`);
  }
});

test('a Freshworks tag change keeps the labels only the Jira issue holds', async t => {
  const p = await pair(t, { start: 'FRESH', items: ['a'], direction: 'FRESH_TO_JIRA' });
  assert.deepEqual(p.created.jira, [['a']]);
  p.setLabels(['a', 'x']);
  p.setTags(['a', 'b']);
  await p.fromFresh();
  assert.deepEqual(p.labels(), ['a', 'x', 'b']);
  p.setTags(['b']);
  await p.fromFresh();
  assert.deepEqual(p.labels(), ['x', 'b']);
  p.clearWrites();
  await p.rounds('JIRA', 4);
  assert.deepEqual(p.writes, { jira: [], fresh: [] });
});

test('a DENY filter keeps routing labels and tags off the other side on create and update and never removes them', async t => {
  // Jira first: the escalation label is not copied; the Freshworks one is never copied back.
  const toFresh = await pair(t, { filter: ESCALATION, start: 'JIRA', items: ['a', 'jira-escalation'] });
  assert.deepEqual(toFresh.created.fresh, [['a']]);
  toFresh.setTags(['a', 'freshworks-escalation']);
  await toFresh.rounds('FRESH', 3);
  assert.deepEqual(toFresh.writes, { jira: [], fresh: [] });
  toFresh.setLabels(['jira-escalation', 'b']);
  await toFresh.rounds('JIRA', 4);
  assert.deepEqual(toFresh.tags(), ['freshworks-escalation', 'b']);
  assert.deepEqual(toFresh.labels(), ['jira-escalation', 'b']);
  assert.deepEqual(toFresh.writes, { jira: [], fresh: [['freshworks-escalation', 'b']] });

  // Freshworks first.
  const toJira = await pair(t, { filter: ESCALATION, start: 'FRESH', items: ['a', 'freshworks-escalation'] });
  assert.deepEqual(toJira.created.jira, [['a']]);
  toJira.setLabels(['a', 'jira-escalation']);
  await toJira.rounds('JIRA', 3);
  assert.deepEqual(toJira.writes, { jira: [], fresh: [] });
  toJira.setTags(['freshworks-escalation', 'c']);
  await toJira.rounds('FRESH', 4);
  assert.deepEqual(toJira.labels(), ['jira-escalation', 'c']);
  assert.deepEqual(toJira.tags(), ['freshworks-escalation', 'c']);
  assert.deepEqual(toJira.writes, { jira: [['jira-escalation', 'c']], fresh: [] });
});

test('an ALLOW filter syncs only the matching labels and tags', async t => {
  const p = await pair(t, { filter: { mode: 'ALLOW', patterns: ['SYNC-*'] }, start: 'JIRA', items: ['sync-a', 'other'] });
  assert.deepEqual(p.created.fresh, [['sync-a']]);
  p.setTags(['sync-a', 'misc']);
  await p.rounds('FRESH', 3);
  assert.deepEqual(p.labels(), ['sync-a', 'other']);
  p.setLabels(['sync-a', 'other', 'sync-b', 'more']);
  await p.rounds('JIRA', 3);
  assert.deepEqual(p.tags(), ['sync-a', 'misc', 'sync-b']);
  assert.deepEqual(p.writes, { jira: [], fresh: [['sync-a', 'misc', 'sync-b']] });
});

test('a changed order of labels or tags writes nothing', async t => {
  const p = await pair(t, { start: 'JIRA', items: ['a', 'b', 'c'] });
  p.setTags(['c', 'a', 'b']);
  await p.rounds('FRESH', 3);
  p.setLabels(['b', 'c', 'a']);
  await p.rounds('JIRA', 3);
  assert.deepEqual(p.writes, { jira: [], fresh: [] });
});

test('no echo over A -> B, B -> A, A -> B rounds under every conflict policy', async t => {
  for (const policy of POLICIES) {
    for (const start of ['JIRA', 'FRESH'] as const) {
      const name = `${policy} from ${start}`;
      const p = await pair(t, { policy, filter: ESCALATION, start, items: ['a', 'jira-escalation', 'freshworks-escalation'] });
      await p.rounds(start === 'JIRA' ? 'FRESH' : 'JIRA');
      await p.rounds(start);
      assert.deepEqual(p.writes, { jira: [], fresh: [] }, `${name}: after the create`);

      // A Jira edit reaches Freshworks once (unless FRESH_WINS blocks it) and never comes back.
      p.setLabels([...p.labels(), 'j']);
      await p.rounds('JIRA');
      assert.deepEqual(p.writes.jira, [], `${name}: no echo to Jira`);
      assert.equal(p.writes.fresh.length, policy === 'FRESH_WINS' ? 0 : 1, `${name}: one Freshworks write`);
      p.clearWrites();

      // A Freshworks edit reaches Jira once (unless JIRA_WINS blocks it) and never comes back.
      p.setTags([...p.tags(), 'f']);
      await p.rounds('FRESH');
      assert.deepEqual(p.writes.fresh, [], `${name}: no echo to Freshworks`);
      assert.equal(p.writes.jira.length, policy === 'JIRA_WINS' ? 0 : 1, `${name}: one Jira write`);
      p.clearWrites();
      await p.rounds('JIRA', 4);
      assert.deepEqual(p.writes, { jira: [], fresh: [] }, `${name}: quiet`);
    }
  }
});

test('changing or removing the filter rewrites each pair once (union, nothing removed), then is quiet', async t => {
  const p = await pair(t, { filter: ESCALATION, start: 'JIRA', items: ['a', 'jira-escalation'] });
  assert.deepEqual(p.created.fresh, [['a']]);

  // A filter that now also keeps out "a": nothing is removed, the escalation label is added.
  p.setFilter({ mode: 'DENY', patterns: ['a'] });
  await p.rounds('JIRA', 4);
  assert.deepEqual(p.tags(), ['a', 'jira-escalation']);
  assert.deepEqual(p.writes, { jira: [], fresh: [['a', 'jira-escalation']] });
  p.clearWrites();
  await p.rounds('JIRA', 4);
  assert.deepEqual(p.writes, { jira: [], fresh: [] });

  // Removing the filter: a tag it kept out reaches Jira once, nothing is removed anywhere.
  p.setFilter({ mode: 'DENY', patterns: ['x'] });
  await p.rounds('JIRA', 4);
  p.setTags(['a', 'jira-escalation', 'x']);
  await p.rounds('FRESH', 4);
  assert.deepEqual(p.writes, { jira: [], fresh: [] }, 'x is filtered');
  p.setFilter(undefined);
  await p.rounds('FRESH', 4);
  assert.deepEqual(p.labels(), ['a', 'jira-escalation', 'x']);
  assert.deepEqual(p.tags(), ['a', 'jira-escalation', 'x']);
  assert.deepEqual(p.writes, { jira: [['a', 'jira-escalation', 'x']], fresh: [] });
});

test('a rule without a filter copies labels and tags on create and merges updates', async t => {
  const p = await pair(t, { start: 'FRESH', items: ['a', 'b'] });
  assert.deepEqual(p.created.jira, [['a', 'b']]);
  p.setTags(['b', 'c']);
  await p.rounds('FRESH', 3);
  assert.deepEqual(p.labels(), ['b', 'c']);
  assert.deepEqual(p.writes, { jira: [['b', 'c']], fresh: [] });
});

test('edits on both sides between polls all arrive where the conflict policy lets them, in either poll order, then quiet', async t => {
  // Each side's own edit must stay visible to the other direction after a merged write (JFSHD-110): the written side's
  // baseline moves only by the difference that run copied.
  const scenarios = [
    { name: 'add + add', start: ['a'], jira: ['a', 'b'], fresh: ['a', 'x'] },
    { name: 'Jira add + Freshworks remove', start: ['a', 'c'], jira: ['a', 'c', 'b'], fresh: ['c'] },
    { name: 'Jira remove + Freshworks add', start: ['a', 'c'], jira: ['a'], fresh: ['a', 'c', 'x'] },
    { name: 'remove + remove', start: ['a', 'c', 'd'], jira: ['a', 'd'], fresh: ['c', 'd'] }
  ];
  const mappingSets: Array<{ name: string; fieldMappings: FieldMapping[] }> = [
    { name: 'bidirectional mapping', fieldMappings: [{ jiraField: 'labels', freshField: 'tags', direction: 'BIDIRECTIONAL' }] },
    { name: 'two one-way mappings', fieldMappings: [
      { jiraField: 'labels', freshField: 'tags', direction: 'JIRA_TO_FRESH' },
      { jiraField: 'labels', freshField: 'tags', direction: 'FRESH_TO_JIRA' }] }
  ];
  const minus = (items: string[], drop: string[]) => items.filter(item => !drop.includes(item));
  const union = (items: string[], more: string[]) => [...new Set([...items, ...more])];
  const sorted = (items: string[]) => [...items].sort();
  for (const policy of POLICIES) {
    for (const { name: mappingName, fieldMappings } of mappingSets) {
      for (const s of scenarios) {
        const addedJ = minus(s.jira, s.start), removedJ = minus(s.start, s.jira);
        const addedF = minus(s.fresh, s.start), removedF = minus(s.start, s.fresh);
        // LAST_WINS lets both edits through; JIRA_WINS / FRESH_WINS let only the winner's difference reach the other
        // side, whose own edit stays where it was made.
        const expected = policy === 'LAST_WINS'
          ? { jira: union(minus(s.start, [...removedJ, ...removedF]), [...addedJ, ...addedF]), fresh: union(minus(s.start, [...removedJ, ...removedF]), [...addedJ, ...addedF]) }
          : policy === 'JIRA_WINS'
            ? { jira: s.jira, fresh: union(minus(s.fresh, removedJ), addedJ) }
            : { jira: union(minus(s.jira, removedF), addedF), fresh: s.fresh };
        for (const start of ['JIRA', 'FRESH'] as const) {
          for (const editFirst of ['JIRA', 'FRESH'] as const) {
            for (const pollFirst of ['JIRA', 'FRESH'] as const) {
              const name = `${policy}, ${mappingName}, ${s.name}, created from ${start}, ${editFirst} edited first, ${pollFirst} polled first`;
              const p = await pair(t, { policy, fieldMappings, start, items: [...s.start] });
              if (editFirst === 'JIRA') { p.setLabels([...s.jira]); p.setTags([...s.fresh]); }
              else { p.setTags([...s.fresh]); p.setLabels([...s.jira]); }
              await p.rounds(pollFirst, 3);
              assert.deepEqual({ jira: sorted(p.labels()), fresh: sorted(p.tags()) }, { jira: sorted(expected.jira), fresh: sorted(expected.fresh) }, name);
              p.clearWrites();
              await p.rounds('JIRA', 4);
              await p.rounds('FRESH', 4);
              assert.deepEqual(p.writes, { jira: [], fresh: [] }, `${name}: quiet`);
            }
          }
        }
      }
    }
  }
});

test('a difference the target already holds still moves its baseline, so a later edit there reaches the other side', async t => {
  // Both sides add 'a'; the first run finds it already on its target and writes nothing. The target then removes 'a':
  // that removal must reach the other side instead of leaving the pair diverged (JFSHD-110).
  for (const start of ['JIRA', 'FRESH'] as const) {
    const p = await pair(t, { policy: 'LAST_WINS', start, items: ['d'] });
    // Both sides polled once, so both checksums are set: the moved baseline must not be hidden behind a stale one.
    await p.rounds('JIRA', 2);
    if (start === 'JIRA') {
      p.setTags(['d', 'a']); p.setLabels(['d', 'a']);
      await p.fromJira();
      p.setTags(['d']);
    } else {
      p.setLabels(['d', 'a']); p.setTags(['d', 'a']);
      await p.fromFresh();
      p.setLabels(['d']);
    }
    await p.rounds(start, 4);
    assert.deepEqual({ jira: p.labels(), fresh: p.tags() }, { jira: ['d'], fresh: ['d'] }, `created from ${start}`);
    p.clearWrites();
    await p.rounds('JIRA', 4);
    await p.rounds('FRESH', 4);
    assert.deepEqual(p.writes, { jira: [], fresh: [] }, `created from ${start}: quiet`);
  }
});

test('a tag shaping leaves out (a space) does not move the Jira baseline, so a later Jira change keeps that tag in Freshworks', async t => {
  const p = await pair(t, { policy: 'LAST_WINS', start: 'JIRA', items: ['d'], labelsScreen: true });
  await p.rounds('FRESH', 2);
  // Jira labels cannot hold a space, so this run writes no labels.
  p.setTags(['d', 'has space']);
  await p.fromFresh();
  assert.deepEqual(p.labels(), ['d']);
  // A later Jira change must not count the unwritten tag as removed in Jira.
  p.setLabels(['d', 'b']);
  await p.fromJira();
  assert.deepEqual(p.tags(), ['d', 'has space', 'b']);
  assert.deepEqual(p.labels(), ['d', 'b']);
});
