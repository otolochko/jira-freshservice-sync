import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import vm from 'node:vm';
import { AppDatabase } from '../db/database.js';
import { mapCustomFieldsFreshToJira, mapCustomFieldsJiraToFresh } from '../services/sync/fieldMappers.js';
import { findPreferredFieldMapping, freshTargetField, jiraTargetField } from '../services/sync/fieldMapping.js';
import { ruleForRecord } from '../services/sync/mappingCondition.js';
import { previewRule } from '../services/sync/rulePreview.js';
import { resolveFreshToJiraValues, resolveJiraToFreshValues } from '../services/sync/ruleMapping.js';
import { explainFreshPriorityToJira, explainFreshStatusToJira, explainJiraPriorityToFresh, explainJiraStatusToFresh } from '../services/sync/statusPriorityRules.js';
import type { FieldMapping, IntegrationRule, SyncDirection } from '../types/index.js';
import { saveConnectedIntegration } from './helpers/connections.js';
import { loadWebModule, plain } from './helpers/dashboardHarness.js';

// The mapping diagram of the rule editor (JFSHD-183, src/web/mappingDiagram.ts) against what the engine resolves, so
// the diagram cannot drift from a real sync, then its layout, keyboard moves and drawing. The module is browser code,
// so it runs from its bundle (loadWebModule).

type Kind = 'statuses' | 'priorities' | 'fields';
type Side = 'jira' | 'fresh';
type Event = 'create' | 'update';
type Arrow = 'used' | 'unused' | 'none';
interface Box { x: number; y: number; width: number; height: number }
interface Node extends Box { id: string; side: Side; key: string; label: string; detail: string; mapped: boolean; selected: boolean; dimmed: boolean; tabStop: boolean; ariaLabel: string }
interface Edge { jiraId: string; freshId: string; toFresh: Arrow; toJira: Arrow; implied: boolean; selected: boolean; dimmed: boolean; d: string; arrows: Array<{ d: string; used: boolean }> }
interface Item { value: string; how: string; row: { stage: Kind; index: number; label: string; focusId: string } | null; used: boolean }
interface Section { title: string; note: string; groups: Array<{ label: string; items: Item[] }> }
interface Diagram {
  width: number; height: number; nodes: Node[]; edges: Edge[];
  details: { title: string; sections: Section[]; merge: string };
  status: string; incomplete: string;
}
interface Value { key: string; label: string }

/** What drawMappingDiagram does to the DOM: elements that record it. */
class FakeElement {
  attrs: Record<string, string> = {};
  children: FakeElement[] = [];
  constructor(readonly name: string) {}
  setAttribute(key: string, value: string) { this.attrs[key] = String(value); }
  appendChild(child: FakeElement) { this.children.push(child); return child; }
  replaceChildren(...children: FakeElement[]) { this.children = children; }
}

const web = loadWebModule('src/web/mappingDiagram.ts', vm.createContext({
  document: { createElementNS: (_ns: string, name: string) => new FakeElement(name) },
}));
const build = (input: object): Diagram => web.buildMappingDiagram(input);

const values = (...labels: string[]): Value[] => labels.map(label => ({ key: label, label }));
const codes = (entries: Record<number, string>): Value[] => Object.entries(entries).map(([key, label]) => ({ key, label }));
const LISTS = {
  statuses: {
    jira: values('To Do', 'In Progress', 'In Review', 'Done', 'Closed', 'Backlog', 'Resolved', 'Doing'),
    fresh: codes({ 2: 'Open', 3: 'Pending', 4: 'Resolved', 5: 'Closed', 6: 'Waiting on Customer', 7: 'Waiting on Third Party' }),
  },
  priorities: {
    jira: values('Highest', 'High', 'Medium', 'Low', 'Lowest', 'Urgent', 'Blocker', 'Trivial', 'Critical', 'P1'),
    fresh: codes({ 1: 'Low', 2: 'Medium', 3: 'High', 4: 'Urgent', 7: 'Custom' }),
  },
};

const BASE: IntegrationRule = {
  id: 'i', name: 'Rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
  statusMappings: [], priorityMappings: [], fieldMappings: [], userSync: { autoMapByEmail: false, userMappings: [] },
  issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false }, syncComments: false, syncInternalNotes: false,
  syncAttachments: false, syncInlineImages: false, createdAt: '', updatedAt: '',
};

const EVENTS: Event[] = ['create', 'update'];
const GROUPS: Record<Event, string> = { create: 'On create', update: 'On update' };
const syncs = (own: string | undefined, direction: SyncDirection) => !own || own === 'BIDIRECTIONAL' || own === direction;

/** The items of one section of the details for `event`: 0 is "Sent to", 1 is "Set from". */
function itemsOf(diagram: Diagram, event: Event, section = 0): Item[] {
  const groups = diagram.details.sections[section].groups;
  return plain(groups.find(group => group.label === GROUPS[event] || group.label === 'On create and update')?.items ?? []);
}

const nodeOf = (diagram: Diagram, id: string): Node => {
  const node = diagram.nodes.find(n => n.id === id);
  assert.ok(node, `no node ${id} in ${diagram.nodes.map(n => n.id).join(', ')}`);
  return node;
};

// --- Statuses and priorities against the engine -----------------------------------------------

/** A form row: the Jira name, the Freshworks code and the rest of the row. */
interface FormRow { jira: string; fresh: number | string; direction?: SyncDirection; isCreationDefault?: boolean }
const row = (jira: string, fresh: number | string, over: Partial<FormRow> = {}): FormRow => ({ jira, fresh, ...over });
const J2F = { direction: 'JIRA_TO_FRESH' as const };
const F2J = { direction: 'FRESH_TO_JIRA' as const };
const DEFAULT = { isCreationDefault: true };

interface ValueScenario { name: string; kind: 'statuses' | 'priorities'; direction?: SyncDirection; rows: FormRow[]; fields?: FieldMapping[] }

const mapping = (jiraField: string, freshField: string, over: Partial<FieldMapping> = {}): FieldMapping =>
  ({ jiraField, freshField, direction: 'BIDIRECTIONAL', ...over });

const STATUS_ROWS = [row('To Do', 2), row('In Progress', 3), row('In Review', 3), row('Done', 4), row('Closed', 5)];
const PRIORITY_ROWS = [row('Low', 1), row('Medium', 2), row('High', 3), row('Highest', 4)];

/** The field mappings that take status or priority from the rows, or only hold them back, as every kind of rows meets them. */
const owners = (field: 'status' | 'priority'): Array<[string, FieldMapping[]]> => [
  [`an active mapping into ${field}`, [mapping('customfield_1', field)]],
  [`a one-way mapping into ${field}`, [mapping('customfield_1', field, J2F)]],
  [`a Freshworks to Jira mapping from a custom field into ${field}`, [mapping(field, 'custom_fields.cf_a', F2J)]],
  [`a mapping into ${field} switched off on create`, [mapping('customfield_1', field, { syncOnCreate: false })]],
  [`a mapping into ${field} switched off on update`, [mapping('customfield_1', field, { syncOnUpdate: false })]],
  [`the default pair one-way Jira to Freshworks`, [mapping(field, field, J2F)]],
  [`the default pair one-way Freshworks to Jira`, [mapping(field, field, F2J)]],
  [`a ${field}.name row`, [mapping(`${field}.name`, field)]],
  [`${field} mirrored into a custom field`, [mapping(field, 'custom_fields.cf_b', J2F)]],
  [`a blank field row before the owner`, [mapping('', ''), mapping('customfield_1', field, J2F)]],
];

const VALUE_SCENARIOS: ValueScenario[] = [
  { name: 'two Jira statuses into one code', kind: 'statuses', rows: STATUS_ROWS },
  { name: 'one-way rows both ways', kind: 'statuses', rows: [row('To Do', 2, J2F), row('Backlog', 2, F2J), row('Done', 4, F2J), row('Done', 5, J2F), row('In Review', 6)] },
  { name: 'rule Jira to Freshworks', kind: 'statuses', direction: 'JIRA_TO_FRESH', rows: [...STATUS_ROWS, row('Backlog', 2, F2J)] },
  { name: 'rule Freshworks to Jira', kind: 'statuses', direction: 'FRESH_TO_JIRA', rows: [...STATUS_ROWS, row('Backlog', 2, J2F)] },
  { name: 'creation default', kind: 'statuses', rows: [row('To Do', 2), row('In Progress', 3, DEFAULT), row('Done', 4)] },
  { name: 'creation default on a Freshworks to Jira row', kind: 'statuses', rows: [row('To Do', 2), row('In Progress', 3, { ...F2J, ...DEFAULT }), row('Done', 4)] },
  { name: 'creation default on a Jira to Freshworks row of another status', kind: 'statuses', rows: [row('To Do', 2), row('Done', 4), row('Backlog', 6, { ...J2F, ...DEFAULT })] },
  { name: 'a second row of the default status', kind: 'statuses', rows: [row('To Do', 2), row('To Do', 3, DEFAULT)] },
  { name: 'no rows', kind: 'statuses', rows: [] },
  { name: 'rows Jira to Freshworks only', kind: 'statuses', rows: [row('To Do', 2, J2F), row('Done', 4, J2F)] },
  { name: 'rows Freshworks to Jira only', kind: 'statuses', rows: [row('To Do', 2, F2J), row('Done', 4, F2J)] },
  { name: 'Jira names in another letter case', kind: 'statuses', rows: [row('done', 4), row('DONE', 5), row(' In progress ', '3')] },
  { name: 'two codes into one Jira status', kind: 'statuses', rows: [row('Done', 4), row('Done', 5)] },
  { name: 'custom codes', kind: 'statuses', rows: [row('In Review', '6'), row('Backlog', 7), row('To Do', 2)] },
  { name: 'blank and half filled rows before others', kind: 'statuses', rows: [row('', ''), row('To Do', ''), row('', 3), row('In Progress', 3), row('Done', 0), row('Done', 4, DEFAULT)] },
  ...owners('status').map(([name, fields]): ValueScenario => ({ name, kind: 'statuses', rows: STATUS_ROWS, fields })),

  { name: 'the usual priorities', kind: 'priorities', rows: PRIORITY_ROWS },
  { name: 'no rows', kind: 'priorities', rows: [] },
  { name: 'two Jira priorities into one code', kind: 'priorities', rows: [row('High', 3), row('Highest', 3), row('Low', 1)] },
  { name: 'one-way rows both ways', kind: 'priorities', rows: [row('Low', 1, J2F), row('Medium', 1, F2J), row('High', 3, F2J), row('High', 4, J2F)] },
  { name: 'rule Jira to Freshworks', kind: 'priorities', direction: 'JIRA_TO_FRESH', rows: [...PRIORITY_ROWS, row('P1', 4, F2J)] },
  { name: 'rule Freshworks to Jira', kind: 'priorities', direction: 'FRESH_TO_JIRA', rows: [...PRIORITY_ROWS, row('P1', 4, J2F)] },
  { name: 'letter case, custom codes and two codes into one priority', kind: 'priorities', rows: [row('high', 3), row('HIGH', 4), row('P1', '7'), row('Trivial', 1)] },
  { name: 'blank and half filled rows before others', kind: 'priorities', rows: [row('', ''), row('Low', ''), row('Medium', 2), row('', 4), row('High', 3)] },
  ...owners('priority').map(([name, fields]): ValueScenario => ({ name, kind: 'priorities', rows: PRIORITY_ROWS, fields })),
];

/** The rows the server would save (complete ones, trimmed), each with its position in the form. */
const savedRows = (scenario: ValueScenario) => scenario.rows
  .map((form, index) => ({ ...form, jira: form.jira.trim(), index }))
  .filter(saved => saved.jira !== '' && Number(saved.fresh) > 0);

/** A field row as the server saves it; undefined for a blank one, which the save refuses. */
const savedField = (field: FieldMapping): FieldMapping | undefined => field.jiraField && field.freshField ? field : undefined;

function engineRule(scenario: ValueScenario): IntegrationRule {
  const saved = savedRows(scenario);
  const statuses = scenario.kind === 'statuses';
  return {
    ...BASE, direction: scenario.direction ?? 'BIDIRECTIONAL',
    statusMappings: statuses ? saved.map(r => ({ jiraStatus: r.jira, freshStatus: r.fresh as number, direction: r.direction, isCreationDefault: r.isCreationDefault })) : [],
    priorityMappings: statuses ? [] : saved.map(r => ({ jiraPriority: r.jira, freshPriority: r.fresh as number, direction: r.direction })),
    fieldMappings: (scenario.fields ?? []).flatMap(field => savedField(field) ?? []),
  };
}

function valueInput(scenario: ValueScenario, event: Event, lists: boolean, selectedId = '') {
  const statuses = scenario.kind === 'statuses';
  return {
    kind: scenario.kind, event, selectedId, focusId: '', freshName: 'Freshservice',
    rule: {
      direction: scenario.direction,
      statusMappings: statuses ? scenario.rows.map(r => ({ jiraStatus: r.jira, freshStatus: r.fresh, direction: r.direction, isCreationDefault: r.isCreationDefault })) : [],
      priorityMappings: statuses ? [] : scenario.rows.map(r => ({ jiraPriority: r.jira, freshPriority: r.fresh, direction: r.direction })),
      fieldMappings: scenario.fields ?? [],
    },
    jira: lists ? LISTS[scenario.kind].jira : [],
    fresh: lists ? LISTS[scenario.kind].fresh : [],
  };
}

/** The field mapping that takes status or priority from the matrix, looked up as ruleMapping.ts does. */
function fieldOwner(rule: IntegrationRule, field: string, direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA', isCreate: boolean): FieldMapping | undefined {
  return findPreferredFieldMapping(rule.fieldMappings, direction, isCreate,
    m => direction === 'JIRA_TO_FRESH' ? freshTargetField(m.freshField) === `standard.${field}` : jiraTargetField(m.jiraField) === field);
}

/**
 * What the engine makes of one value: the other side's code or name in lower case, `No change`, or for an owned value
 * whether the field mapping writes it; `position` is the saved row (from 1) that decided, 0 without one.
 */
async function engineAnswer(rule: IntegrationRule, kind: 'statuses' | 'priorities', node: Node, isCreate: boolean): Promise<{ value: string; position: number; owner?: FieldMapping }> {
  const statuses = kind === 'statuses';
  const field = statuses ? 'status' : 'priority';
  const direction = node.side === 'jira' ? 'JIRA_TO_FRESH' : 'FRESH_TO_JIRA';
  const owner = fieldOwner(rule, field, direction, isCreate);
  const fromMapping = (value: unknown) => value === undefined ? 'Not written' : 'Set by a field mapping';
  const position = (via: string) => Number(/#(\d+)/.exec(via)?.[1] ?? 0);
  const source = { value: 'x' };
  if (node.side === 'jira') {
    const issue: any = { key: 'P-1', fields: { status: { name: node.label }, priority: { name: node.label }, assignee: null, customfield_1: source } };
    const resolved = await resolveJiraToFreshValues(rule, issue, {} as any, isCreate);
    const mapped = statuses ? resolved.mappedStatus : resolved.mappedPriority;
    if (owner) {
      assert.equal(mapped, undefined, `the engine resolves an owned ${field}`);
      return { value: fromMapping(resolved.mappedCustomFields.standard[field]), position: 0, owner };
    }
    const { via } = statuses ? explainJiraStatusToFresh(node.label, rule, isCreate) : explainJiraPriorityToFresh(node.label, rule);
    return { value: mapped === undefined ? 'No change' : String(mapped), position: position(via) };
  }
  const code = Number(node.key);
  const ticket: any = { id: 1, status: code, priority: code, responder_id: null, custom_fields: { cf_a: 'x' } };
  const resolved = await resolveFreshToJiraValues(rule, ticket, isCreate);
  const engineOwner = statuses ? resolved.statusMapping : resolved.priorityMapping;
  assert.equal(engineOwner, owner, `the engine's ${field} mapping`);
  if (owner) return { value: fromMapping(resolved.mappedCustomFields.system[field]), position: 0, owner };
  const target = statuses ? resolved.targetJiraStatus : (resolved.targetJiraPriority as { name: string }).name;
  const { via } = statuses ? explainFreshStatusToJira(code, rule, isCreate) : explainFreshPriorityToJira(code, rule);
  return { value: target === undefined ? 'No change' : target.toLowerCase(), position: position(via) };
}

const NO_TARGET = new Set(['No change', 'Not written', 'Set by a field mapping']);
/** A diagram item's value in the engine's terms: the code of `Pending (3)`, a Jira name in lower case. */
function answerOf(value: string, from: Side): string {
  if (NO_TARGET.has(value)) return value;
  return from === 'jira' ? /\((\d+)\)$/.exec(value)![1] : value.toLowerCase();
}
const targetId = (kind: Kind, from: Side, answer: string) => `${kind}:${from === 'jira' ? 'fresh' : 'jira'}:${answer}`;

test('statuses and priorities: every value of both sides resolves on create and update as the engine resolves it', async () => {
  const mismatches: string[] = [];
  let compared = 0;
  for (const scenario of VALUE_SCENARIOS) {
    const rule = engineRule(scenario);
    const saved = savedRows(scenario);
    const field = scenario.kind === 'statuses' ? 'status' : 'priority';
    for (const lists of [true, false]) {
      for (const event of EVENTS) {
        const isCreate = event === 'create';
        const at = `${scenario.kind}, ${scenario.name}, ${lists ? 'with' : 'without'} lists, on ${event}`;
        const nodes = build(valueInput(scenario, event, lists)).nodes;
        const answers = new Map<string, { value: string; node: Node }>();
        for (const node of nodes) {
          const direction = node.side === 'jira' ? 'JIRA_TO_FRESH' : 'FRESH_TO_JIRA';
          const diagram = build(valueInput(scenario, event, lists, node.id));
          const where = `${at}, node ${node.id}`;
          const leaving = diagram.edges
            .filter(edge => (node.side === 'jira' ? edge.jiraId : edge.freshId) === node.id && (node.side === 'jira' ? edge.toFresh : edge.toJira) === 'used')
            .map(edge => node.side === 'jira' ? edge.freshId : edge.jiraId);
          if (!syncs(rule.direction, direction)) {
            const section = diagram.details.sections[0];
            if (!section.note || section.groups.length || leaving.length) mismatches.push(`${where}: the rule does not sync ${direction}, the diagram says it does`);
            continue;
          }
          const engine = await engineAnswer(rule, scenario.kind as 'statuses' | 'priorities', node, isCreate);
          answers.set(node.id, { value: engine.value, node });
          const items = itemsOf(diagram, event);
          compared++;
          if (items.length !== 1) { mismatches.push(`${where}: ${items.length} items ${JSON.stringify(items)}`); continue; }
          const [item] = items;
          const model = answerOf(item.value, node.side);
          if (model !== engine.value) mismatches.push(`${where}: model ${model} (${item.how}), engine ${engine.value}`);

          let expectedRow: object | null = null;
          if (engine.owner) {
            const index = scenario.fields!.indexOf(engine.owner);
            expectedRow = { stage: 'fields', index, label: `Field row ${index + 1}`, focusId: `wizard-field-row-${index}` };
          } else if (engine.position) {
            const index = saved[engine.position - 1].index;
            expectedRow = { stage: scenario.kind, index, label: `Row ${index + 1}`, focusId: `wizard-${field}-row-${index}` };
          }
          if (JSON.stringify(item.row) !== JSON.stringify(expectedRow)) mismatches.push(`${where}: model row ${JSON.stringify(item.row)}, engine ${JSON.stringify(expectedRow)}`);
          if (item.used !== (engine.value !== 'No change' && engine.value !== 'Not written')) mismatches.push(`${where}: used=${item.used} for ${engine.value}`);

          // The filled arrowheads that leave the selected value lead to what the engine writes, and only there.
          const expected = NO_TARGET.has(engine.value) ? [] : [targetId(scenario.kind, node.side, engine.value)];
          if (JSON.stringify([...new Set(leaving)]) !== JSON.stringify(expected)) mismatches.push(`${where}: filled arrowheads to ${JSON.stringify(leaving)}, engine ${JSON.stringify(expected)}`);
        }

        // "Set from" names the values of the other side that the engine turns into the selected one.
        for (const node of nodes) {
          const other: Side = node.side === 'jira' ? 'fresh' : 'jira';
          if (!syncs(rule.direction, other === 'jira' ? 'JIRA_TO_FRESH' : 'FRESH_TO_JIRA')) continue;
          if (fieldOwner(rule, field, other === 'jira' ? 'JIRA_TO_FRESH' : 'FRESH_TO_JIRA', isCreate)) continue;
          const diagram = build(valueInput(scenario, event, lists, node.id));
          const used = itemsOf(diagram, event, 1).filter(item => item.used).map(item => item.value);
          // A shortened list names no values.
          if (used.some(value => / and \d+ more$/.test(value))) continue;
          // A value only a built-in rule leads to is in no record.
          const records = [...answers.values()].filter(answer => answer.node.side === other
            && !(answer.node.detail.includes('not in the loaded list') && !answer.node.mapped));
          const into = records.filter(answer => targetId(scenario.kind, other, answer.value) === node.id);
          // The default for new tickets names no values: every record of the other side must end up here.
          if (used.some(value => value.startsWith('Every '))) {
            if (into.length !== records.length) mismatches.push(`${at}, node ${node.id}: "Set from" says every value, engine ${into.length} of ${records.length}`);
            continue;
          }
          const named = used.flatMap(value => value.split(', ')).sort();
          const sources = into.map(answer => other === 'fresh' ? `${answer.node.label} (${answer.node.key})` : answer.node.label).sort();
          if (JSON.stringify(named) !== JSON.stringify(sources)) mismatches.push(`${at}, node ${node.id}: "Set from" names ${JSON.stringify(named)}, engine ${JSON.stringify(sources)}`);
        }
      }
    }
  }
  assert.ok(compared > 1000, `only ${compared} values compared`);
  assert.deepEqual(mismatches, []);
});

test('statuses and priorities: a row has a filled arrowhead exactly where the engine takes it, and none where nothing syncs', () => {
  const mismatches: string[] = [];
  for (const scenario of VALUE_SCENARIOS) {
    const rule = engineRule(scenario);
    const saved = savedRows(scenario);
    const statuses = scenario.kind === 'statuses';
    const field = statuses ? 'status' : 'priority';
    const left = scenario.rows.map((_row, index) => index + 1).filter(number => !saved.some(r => r.index === number - 1));
    for (const event of EVENTS) {
      const isCreate = event === 'create';
      const at = `${scenario.kind}, ${scenario.name}, on ${event}`;
      const diagram = build(valueInput(scenario, event, true));
      const edges = diagram.edges.filter(edge => !edge.implied);
      assert.equal(edges.length, saved.length, `${at}: one line per filled in row`);
      assert.equal(diagram.incomplete, !left.length ? '' : `${left.length === 1 ? 'Row' : 'Rows'} ${left.join(', ')} ${left.length === 1 ? 'is' : 'are'} not filled in yet and left out.`, at);
      saved.forEach((r, i) => {
        const edge = edges[i];
        const where = `${at}, row ${r.index + 1} (${r.jira} / ${r.fresh})`;
        assert.deepEqual([edge.jiraId, edge.freshId], [`${scenario.kind}:jira:${r.jira.toLowerCase()}`, `${scenario.kind}:fresh:${Number(r.fresh)}`], where);
        for (const direction of ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] as const) {
          const model = direction === 'JIRA_TO_FRESH' ? edge.toFresh : edge.toJira;
          let engine: Arrow = 'none';
          if (syncs(rule.direction, direction) && syncs(r.direction, direction)) {
            const { via } = direction === 'JIRA_TO_FRESH'
              ? (statuses ? explainJiraStatusToFresh(r.jira, rule, isCreate) : explainJiraPriorityToFresh(r.jira, rule))
              : (statuses ? explainFreshStatusToJira(Number(r.fresh), rule, isCreate) : explainFreshPriorityToJira(Number(r.fresh), rule));
            engine = !fieldOwner(rule, field, direction, isCreate) && via.endsWith(`#${i + 1}${via.startsWith('creation default') ? ')' : ''}`) ? 'used' : 'unused';
          }
          if (model !== engine) mismatches.push(`${where}, ${direction}: model ${model}, engine ${engine}`);
        }
        assert.equal(edge.arrows.length, [edge.toFresh, edge.toJira].filter(arrow => arrow !== 'none').length, where);
      });
    }
  }
  assert.deepEqual(mismatches, []);
});

// --- Fields against the mappers ---------------------------------------------------------------

/** Every source value names its side and field, so a value the mappers wrote says where it came from. */
const ISSUE_FIELDS: any = {
  summary: 'J:summary', description: '<p>J:description</p>', status: { name: 'J:status' }, priority: { name: 'J:priority' },
  assignee: { value: 'J:assignee' }, customfield_1: 'J:customfield_1', customfield_2: 'J:customfield_2', customfield_blank: '',
};
const TICKET: any = {
  subject: 'F:subject', description: '<p>F:description</p>', status: 'F:status', priority: 'F:priority', responder_id: 'F:responder_id',
  custom_fields: { cf_a: 'F:cf_a', cf_b: 'F:cf_b', cf_x: 'F:cf_x', cf_key: 'F:cf_key', cf_blank: '' },
};

interface FieldScenario { name: string; direction?: SyncDirection; rows: FieldMapping[] }

const FIELD_SCENARIOS: FieldScenario[] = [
  { name: 'no rows', rows: [] },
  { name: 'bidirectional', rows: [mapping('customfield_1', 'custom_fields.cf_a'), mapping('fields.customfield_2', 'cf_b')] },
  { name: 'one-way both ways', rows: [mapping('customfield_1', 'cf_a', J2F), mapping('customfield_2', 'cf_b', F2J)] },
  { name: 'create-only', rows: [mapping('customfield_1', 'cf_a', { syncOnUpdate: false })] },
  { name: 'update-only', rows: [mapping('customfield_1', 'cf_a', { syncOnCreate: false })] },
  { name: 'both switches off', rows: [mapping('customfield_1', 'cf_a', { syncOnCreate: false, syncOnUpdate: false })] },
  { name: 'two rows into the subject, spelled title and subject', rows: [mapping('customfield_1', 'title'), mapping('customfield_2', 'subject')] },
  { name: 'two rows into cf_x, spelled with and without custom_fields', rows: [mapping('customfield_1', 'cf_x', J2F), mapping('customfield_2', 'custom_fields.cf_x', J2F)] },
  { name: 'two rows into the status, spelled status and status.name', rows: [mapping('status', 'cf_a', F2J), mapping('status.name', 'cf_b', F2J), mapping('customfield_1', 'status', J2F), mapping('customfield_2', 'status', J2F)] },
  { name: 'the first of two competing rows is off on create', rows: [mapping('customfield_1', 'cf_x', { syncOnCreate: false }), mapping('customfield_2', 'custom_fields.cf_x')] },
  { name: 'one Jira field into two ticket fields', rows: [mapping('customfield_1', 'cf_a'), mapping('customfield_1', 'cf_b')] },
  { name: 'rows that displace default pairs', rows: [mapping('customfield_1', 'subject', J2F), mapping('summary', 'cf_a', F2J), mapping('customfield_2', 'priority'), mapping('description', 'cf_b'), mapping('assignee', 'cf_x')] },
  { name: 'a default pair one-way Jira to Freshworks', rows: [mapping('summary', 'subject', J2F), mapping('description', 'description', J2F), mapping('status', 'status', J2F)] },
  { name: 'a default pair one-way Freshworks to Jira', rows: [mapping('summary', 'title', F2J), mapping('priority', 'priority', F2J), mapping('assignee.accountId', 'responder_id', F2J)] },
  { name: 'a default pair switched off', rows: [mapping('summary', 'subject', { syncOnUpdate: false }), mapping('status.name', 'status', { syncOnCreate: false })] },
  { name: 'summary mirrored into a custom field', rows: [mapping('summary', 'cf_a', J2F), mapping('title', 'cf_b', J2F)] },
  { name: 'the issue key', rows: [mapping('key', 'cf_key'), mapping('issuekey', 'custom_fields.cf_a', J2F)] },
  { name: 'a value for an empty source', rows: [
    mapping('customfield_blank', 'cf_a', { ...J2F, defaultValueOnCreate: 'J:customfield_blank (default)', emptyFallback: 'J:customfield_blank (fallback)' }),
    mapping('customfield_2', 'cf_blank', { ...F2J, defaultValueOnCreate: 'F:cf_blank (default)', emptyFallback: 'F:cf_blank (fallback)' }),
  ] },
  { name: 'blank rows before others', rows: [mapping('', ''), mapping('customfield_1', ''), mapping(' customfield_2 ', ' cf_b ')] },
  { name: 'rule Jira to Freshworks', direction: 'JIRA_TO_FRESH', rows: [mapping('customfield_1', 'cf_a'), mapping('customfield_2', 'cf_b', F2J), mapping('summary', 'subject', F2J)] },
  { name: 'rule Freshworks to Jira', direction: 'FRESH_TO_JIRA', rows: [mapping('customfield_1', 'cf_a'), mapping('customfield_2', 'cf_b', J2F), mapping('summary', 'subject', J2F)] },
];

const DEFAULT_PAIRS = [
  ['summary', 'subject'], ['description', 'description'], ['status', 'standard.status'], ['priority', 'standard.priority'], ['assignee', 'standard.responder_id'],
];

function fieldInput(scenario: FieldScenario, event: Event, selectedId = '') {
  return { kind: 'fields', event, selectedId, focusId: '', freshName: 'Freshservice', rule: { direction: scenario.direction, fieldMappings: scenario.rows }, jira: [], fresh: [] };
}

/** The pairs `jiraNodeId > freshNodeId` that carry a value in one mapper pass. */
function mapperPairs(rule: IntegrationRule, direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA', isCreate: boolean): string[] {
  const pairs: string[] = [];
  const carried = (target: string, value: unknown) => {
    if (value === undefined || value === null || value === '') return;
    const text = String(value);
    const source = text === 'P-1' ? 'key' : /[JF]:(\w+)/.exec(text)?.[1];
    assert.ok(source, `a value of unknown origin in ${target}: ${text}`);
    pairs.push(direction === 'JIRA_TO_FRESH'
      ? `fields:jira:${source} > fields:fresh:${target}`
      : `fields:jira:${target} > fields:fresh:${freshTargetField(source)}`);
  };
  if (direction === 'JIRA_TO_FRESH') {
    const mapped = mapCustomFieldsJiraToFresh(rule, ISSUE_FIELDS, isCreate, 'P-1');
    carried('subject', mapped.subject);
    carried('description', mapped.description);
    for (const [key, value] of Object.entries(mapped.standard)) carried(`standard.${key}`, value);
    for (const [key, value] of Object.entries(mapped.custom)) carried(`custom.${key}`, value);
  } else {
    const mapped = mapCustomFieldsFreshToJira(rule, TICKET, isCreate);
    carried('summary', mapped.summary);
    carried('description', mapped.description);
    for (const [key, value] of Object.entries({ ...mapped.system, ...mapped.custom })) carried(key, value);
  }
  return pairs;
}

const savedFieldRows = (scenario: FieldScenario): FieldMapping[] => scenario.rows
  .map(r => ({ ...r, jiraField: r.jiraField.trim(), freshField: r.freshField.trim() }))
  .flatMap(r => savedField(r) ?? []);

test('fields: the filled arrowheads of the rows are the pairs the mappers carry, the built-in lines the pairs no row owns', () => {
  const mismatches: string[] = [];
  for (const scenario of FIELD_SCENARIOS) {
    const rule: IntegrationRule = { ...BASE, direction: scenario.direction ?? 'BIDIRECTIONAL', fieldMappings: savedFieldRows(scenario) };
    for (const event of EVENTS) {
      const isCreate = event === 'create';
      const diagram = build(fieldInput(scenario, event));
      for (const direction of ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] as const) {
        const where = `fields, ${scenario.name}, ${direction} on ${event}`;
        const on = syncs(rule.direction, direction);
        const arrow = (edge: Edge) => direction === 'JIRA_TO_FRESH' ? edge.toFresh : edge.toJira;
        const used = (implied: boolean) => [...new Set(diagram.edges.filter(edge => edge.implied === implied && arrow(edge) === 'used')
          .map(edge => `${edge.jiraId} > ${edge.freshId}`))].sort();

        const carried = on ? mapperPairs(rule, direction, isCreate).sort() : [];
        const rows = used(false);
        if (JSON.stringify(rows) !== JSON.stringify(carried)) mismatches.push(`${where}: rows used ${JSON.stringify(rows)}, mapper carries ${JSON.stringify(carried)}`);

        const builtIn = !on ? [] : DEFAULT_PAIRS.filter(([jira, fresh]) => !findPreferredFieldMapping(rule.fieldMappings, direction, isCreate, m => direction === 'JIRA_TO_FRESH'
          ? freshTargetField(m.freshField) === fresh
          : (jiraTargetField(m.jiraField) === 'title' ? 'summary' : jiraTargetField(m.jiraField)) === jira))
          .map(([jira, fresh]) => `fields:jira:${jira} > fields:fresh:${fresh}`).sort();
        const implied = used(true);
        if (JSON.stringify(implied) !== JSON.stringify(builtIn)) mismatches.push(`${where}: built-in lines ${JSON.stringify(implied)}, engine ${JSON.stringify(builtIn)}`);

        // The details of a source field name the same targets as its lines.
        for (const node of diagram.nodes.filter(n => n.side === (direction === 'JIRA_TO_FRESH' ? 'jira' : 'fresh'))) {
          const selected = build(fieldInput(scenario, event, node.id));
          const targets = [...new Set(itemsOf(selected, event).filter(item => item.used).map(item => item.value))].sort();
          const expected = [...new Set([...carried, ...builtIn].map(pair => pair.split(' > '))
            .filter(pair => pair[direction === 'JIRA_TO_FRESH' ? 0 : 1] === node.id)
            .map(pair => nodeOf(selected, pair[direction === 'JIRA_TO_FRESH' ? 1 : 0]).label))].sort();
          if (on && JSON.stringify(targets) !== JSON.stringify(expected)) mismatches.push(`${where}, node ${node.id}: details say ${JSON.stringify(targets)}, engine ${JSON.stringify(expected)}`);
        }
      }
      for (const edge of diagram.edges) {
        const filledArrows = edge.arrows.filter(a => a.used).length;
        assert.equal(filledArrows, [edge.toFresh, edge.toJira].filter(a => a === 'used').length, `fields, ${scenario.name}, ${edge.jiraId} / ${edge.freshId}`);
      }
    }
    const rows = build(fieldInput(scenario, 'create')).edges.filter(edge => !edge.implied);
    const complete = savedFieldRows(scenario);
    assert.equal(rows.length, complete.length, `fields, ${scenario.name}: one line per filled in row`);
    complete.forEach((r, i) => {
      const readsKey = ['key', 'issuekey'].includes(r.jiraField);
      assert.equal(rows[i].toFresh === 'none', !(syncs(rule.direction, 'JIRA_TO_FRESH') && syncs(r.direction, 'JIRA_TO_FRESH')), `fields, ${scenario.name}, row ${i + 1} to Freshworks`);
      assert.equal(rows[i].toJira === 'none', !(syncs(rule.direction, 'FRESH_TO_JIRA') && syncs(r.direction, 'FRESH_TO_JIRA') && !readsKey), `fields, ${scenario.name}, row ${i + 1} to Jira`);
    });
  }
  assert.deepEqual(mismatches, []);
});

// --- The rule preview ------------------------------------------------------------------------

/** A client whose reads come from `reads`; any other method is a write and throws. */
const readOnlyClient = (reads: Record<string, unknown>): any => new Proxy(reads, {
  get: (target, name: string) => name in target || name === 'then' || typeof name === 'symbol'
    ? target[name] : () => { throw new Error(`preview called ${name}`); },
});

async function proposedStatus(t: TestContext, rows: FormRow[], source: { issueStatus?: string; ticketStatus?: number }, linked: boolean): Promise<unknown> {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const ids = saveConnectedIntegration(db, engineRule({ name: 'preview', kind: 'statuses', rows }));
  const issue = { id: '1', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'Printer', description: null,
    assignee: null, status: { name: source.issueStatus ?? 'Backlog' }, priority: { name: 'Medium' } } };
  const ticket = { id: 5, subject: 'VPN', description: '', status: source.ticketStatus ?? 7, priority: 2, responder_id: null };
  if (linked) db.saveSyncLink({ id: 'l1', integrationId: 'i', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 5, ...ids } as any);
  const result = await previewRule(db, {
    jiraClient: readOnlyClient({ getIssue: async () => issue, getEditMeta: async () => ({}), getCreateFieldMeta: async () => undefined }),
    freshClient: readOnlyClient({ getTicket: async () => ticket, dateTimezone: undefined }),
    ...ids,
  }, db.getIntegration('i')!, source.issueStatus ? { jiraKey: 'P-1' } : { freshTicketId: 5 });
  assert.equal(result.action, linked ? 'UPDATE' : 'CREATE');
  assert.deepEqual(result.errors, []);
  return result.fields.find(f => f.field === 'status')?.proposed;
}

test('the rule preview proposes the status the diagram names, for a new and a linked pair', async t => {
  const rows = [row('To Do', 2, DEFAULT), row('In Progress', 3), row('In Review', 3)];
  const scenario: ValueScenario = { name: 'preview', kind: 'statuses', rows };
  const named = (nodeId: string, event: Event) => itemsOf(build(valueInput(scenario, event, true, nodeId)), event)[0].value;

  assert.equal(named('statuses:jira:in review', 'create'), 'Open (2)');
  assert.equal(await proposedStatus(t, rows, { issueStatus: 'In Review' }, false), 2);
  assert.equal(named('statuses:jira:in review', 'update'), 'Pending (3)');
  assert.equal(await proposedStatus(t, rows, { issueStatus: 'In Review' }, true), 3);

  for (const linked of [false, true]) {
    const event = linked ? 'update' : 'create';
    assert.equal(named('statuses:fresh:3', event), 'In Progress');
    assert.equal(await proposedStatus(t, rows, { ticketStatus: 3 }, linked), 'In Progress', event);
  }
  // A code without a row: an update leaves the status, which the preview lists as nothing to write.
  assert.equal(named('statuses:fresh:4', 'update'), 'No change');
  assert.equal(await proposedStatus(t, rows, { ticketStatus: 4 }, true), undefined);
});

// --- The acceptance criteria ------------------------------------------------------------------

const PENDING: ValueScenario = { name: 'two into Pending', kind: 'statuses', rows: [row('In Progress', 3), row('In Review', 3)] };

test('two Jira statuses into Pending show both lines, the way back and a neutral merge note', () => {
  const diagram = build(valueInput(PENDING, 'update', true, 'statuses:fresh:3'));
  assert.deepEqual(plain(diagram.edges.filter(edge => !edge.implied).map(e => [e.jiraId, e.freshId, e.toFresh, e.toJira])), [
    ['statuses:jira:in progress', 'statuses:fresh:3', 'used', 'used'],
    ['statuses:jira:in review', 'statuses:fresh:3', 'used', 'unused'],
  ]);
  assert.deepEqual(itemsOf(diagram, 'update').map(item => [item.value, item.row?.label]), [['In Progress', 'Row 1']]);
  for (const id of ['statuses:fresh:3', 'statuses:jira:in review', 'statuses:jira:in progress']) {
    const { merge } = build(valueInput(PENDING, 'update', true, id)).details;
    assert.match(merge, /^On update, 2 Jira statuses become Pending \(3\): In Progress, In Review\./, id);
    assert.match(merge, /always gives In Progress, so In Review cannot be restored from it\. This is allowed\.$/, id);
    assert.doesNotMatch(merge, /error|warning|invalid/i, id);
  }
  assert.equal(build(valueInput(PENDING, 'update', true, 'statuses:jira:done')).details.merge, '');
});

test('fields with a condition: every row that can write is used, and says what it depends on', () => {
  const on = (value: string) => [{ field: 'labels', operator: 'CONTAINS' as const, value }];
  const fieldMappings: FieldMapping[] = [
    { jiraField: 'customfield_1', freshField: 'cf_x', direction: 'BIDIRECTIONAL', condition: { jiraFilters: on('vip') } },
    { jiraField: 'customfield_2', freshField: 'custom_fields.cf_x', direction: 'JIRA_TO_FRESH', condition: { jiraFilters: on('new') }, defaultValueOnCreate: 'none' },
    { jiraField: 'customfield_3', freshField: 'cf_x', direction: 'JIRA_TO_FRESH' },
    { jiraField: 'customfield_4', freshField: 'cf_x', direction: 'JIRA_TO_FRESH' },
  ];
  const input = (selectedId: string) => ({ kind: 'fields', event: 'create', selectedId, focusId: '', rule: { direction: 'BIDIRECTIONAL', fieldMappings }, freshName: 'Freshservice', jira: [], fresh: [] });
  const diagram = build(input('fields:fresh:custom.cf_x'));
  assert.deepEqual(plain(diagram.edges.filter(edge => !edge.implied).map(edge => edge.toFresh)), ['used', 'used', 'used', 'unused']);
  assert.deepEqual(itemsOf(diagram, 'create', 1).map(item => [item.how, item.used]), [
    ['only when labels CONTAINS "vip"', true],
    ['when the condition of row 1 is not met; only when labels CONTAINS "new"; an empty value becomes "none"', true],
    ['when the conditions of rows 1 and 2 are not met', true],
    ['not written: row 3 already fills this field', false],
  ]);
  // The engine takes the value from the row the texts name, for a record of each kind.
  const rule: IntegrationRule = { ...BASE, fieldMappings };
  for (const [labels, from] of [[['vip', 'new'], 'one'], [['new'], 'two'], [[], 'three']] as const) {
    const issue = { id: '1', key: 'P-1', fields: { labels: [...labels], customfield_1: 'one', customfield_2: 'two', customfield_3: 'three', customfield_4: 'four' } };
    assert.equal(mapCustomFieldsJiraToFresh(ruleForRecord(rule, 'JIRA_TO_FRESH', issue as any), issue.fields, true, 'P-1').custom.cf_x, from);
  }
});

test('a status that conditional field rows own: the details name each row with its condition, and when nothing is written', () => {
  const condition = { jiraFilters: [{ field: 'labels', operator: 'CONTAINS' as const, value: 'vip' }] };
  const how = (...fieldMappings: FieldMapping[]) => itemsOf(build({ kind: 'statuses', event: 'update', selectedId: 'statuses:jira:done', focusId: '', freshName: 'Freshservice',
    rule: { direction: 'BIDIRECTIONAL', statusMappings: [{ jiraStatus: 'Done', freshStatus: 4 }], fieldMappings }, jira: values('Done'), fresh: [] }), 'update')[0].how;
  const row: FieldMapping = { jiraField: 'customfield_1', freshField: 'status', direction: 'JIRA_TO_FRESH', condition };
  const first = 'customfield_1 ⟷ status only when labels CONTAINS "vip"';
  assert.equal(how({ ...row, condition: undefined }), 'customfield_1 ⟷ status; the rows of this matrix are not used');
  assert.equal(how(row), first + '; the rows of this matrix are not used; nothing is written when its condition is not met');
  assert.equal(how(row, { ...row, jiraField: 'customfield_2' }), first + ', otherwise customfield_2 ⟷ status only when labels CONTAINS "vip"; the rows of this matrix are not used; nothing is written when none of the conditions is met');
  assert.equal(how(row, { ...row, jiraField: 'customfield_2', condition: undefined }), first + ', otherwise customfield_2 ⟷ status; the rows of this matrix are not used');
});

test('a one-way field has no arrowhead back', () => {
  const scenario: FieldScenario = { name: 'one-way', rows: [mapping('customfield_1', 'cf_a', J2F), mapping('customfield_2', 'cf_b', F2J)] };
  const [forth, back] = build(fieldInput(scenario, 'update')).edges;
  assert.deepEqual([forth.toFresh, forth.toJira, forth.arrows.length], ['used', 'none', 1]);
  assert.deepEqual([back.toFresh, back.toJira, back.arrows.length], ['none', 'used', 1]);
});

test('a create-only field differs between create and update and says why', () => {
  const scenario: FieldScenario = { name: 'create-only', rows: [mapping('customfield_1', 'cf_a', { ...J2F, syncOnUpdate: false })] };
  const edge = (event: Event) => build(fieldInput(scenario, event)).edges[0];
  assert.deepEqual([edge('create').toFresh, edge('update').toFresh], ['used', 'unused']);
  const diagram = build(fieldInput(scenario, 'update', 'fields:jira:customfield_1'));
  assert.deepEqual(plain(diagram.details.sections[0].groups.map(group => group.label)), ['On create', 'On update']);
  assert.deepEqual(itemsOf(diagram, 'create').map(item => [item.value, item.how, item.used]), [['cf_a', '', true]]);
  assert.deepEqual(itemsOf(diagram, 'update').map(item => [item.value, item.how, item.used]), [['cf_a', 'not written: Sync on update is off', false]]);
});

test('a status without a row stays on update and gets the built-in value on create', () => {
  const diagram = build(valueInput(PENDING, 'update', true, 'statuses:jira:backlog'));
  assert.deepEqual(itemsOf(diagram, 'update').map(item => [item.value, item.how]), [['No change', 'no Jira → Freshservice row for this status: the Freshservice status stays as it is']]);
  assert.deepEqual(itemsOf(diagram, 'create').map(item => [item.value, item.how]), [['Open (2)', 'no Jira → Freshservice row: built-in default']]);
  assert.match(nodeOf(diagram, 'statuses:jira:backlog').detail, /no row/);
  const line = (event: Event) => build(valueInput(PENDING, event, true, 'statuses:jira:backlog')).edges.filter(edge => edge.jiraId === 'statuses:jira:backlog');
  assert.deepEqual(plain(line('update')), []);
  assert.deepEqual(plain(line('create').map(edge => [edge.freshId, edge.implied, edge.toFresh, edge.toJira])), [['statuses:fresh:2', true, 'used', 'none']]);
});

test('the default for new tickets wins on create, is named and leaves updates to the rows', () => {
  const scenario: ValueScenario = { name: 'default', kind: 'statuses', rows: [row('To Do', 2), row('In Progress', 3, DEFAULT)] };
  const diagram = build(valueInput(scenario, 'create', true, 'statuses:jira:to do'));
  assert.match(nodeOf(diagram, 'statuses:fresh:3').detail, /default for new tickets/);
  assert.deepEqual(itemsOf(diagram, 'create').map(item => [item.value, item.how, item.row?.label]), [['Pending (3)', 'the default for new tickets', 'Row 2']]);
  assert.deepEqual(itemsOf(diagram, 'update').map(item => [item.value, item.row?.label]), [['Open (2)', 'Row 1']]);
  assert.equal(diagram.edges.find(edge => !edge.implied && edge.jiraId === 'statuses:jira:to do')!.toFresh, 'unused');
  assert.equal(build(valueInput(scenario, 'update', true, 'statuses:jira:to do')).edges.find(edge => edge.jiraId === 'statuses:jira:to do')!.toFresh, 'used');
  const from = build(valueInput(scenario, 'create', true, 'statuses:fresh:3'));
  assert.deepEqual(itemsOf(from, 'create', 1).map(item => [item.value, item.how]), [['Every Jira status', 'the default for new tickets']]);
});

// --- Layout, keyboard and drawing -------------------------------------------------------------

/** Diagrams of every kind, among them a node with many lines, one without any and an empty one. */
const DRAWN: Array<[string, object]> = [
  ['statuses with lists', valueInput({ name: '', kind: 'statuses', rows: [...STATUS_ROWS, row('Backlog', 3), row('Resolved', 3), row('Doing', 3)] }, 'create', true)],
  ['statuses without lists', valueInput({ name: '', kind: 'statuses', rows: STATUS_ROWS }, 'update', false)],
  ['priorities', valueInput({ name: '', kind: 'priorities', rows: PRIORITY_ROWS }, 'create', true)],
  ['default fields', fieldInput({ name: '', rows: [] }, 'create')],
  ['many rows into one field', fieldInput({ name: '', rows: Array.from({ length: 6 }, (_, i) => mapping(`customfield_${i}`, 'cf_a')) }, 'update')],
  ['displaced defaults', fieldInput(FIELD_SCENARIOS.find(s => s.name === 'rows that displace default pairs')!, 'create')],
  ['nothing', valueInput({ name: '', kind: 'statuses', rows: [] }, 'create', false)],
];

/** One section of the details in full: `[group, value, how, row, used]` for every item. */
const linesOf = (diagram: Diagram, section: number) => plain(diagram.details.sections[section].groups)
  .flatMap((group: { label: string; items: Item[] }) => group.items.map(item => [group.label, item.value, item.how, item.row?.label ?? '', item.used]));

test('details of a status: the row that wins, the rows it beats, the default, keywords and the other direction', () => {
  const rows = [row('To Do', 2, { isCreationDefault: true }), row('In Progress', 3), row('In Review', 3), row('Backlog', 2, { direction: 'FRESH_TO_JIRA' })];
  const of = (id: string, over: object = {}) => build({ ...valueInput({ name: '', kind: 'statuses', rows }, 'update', true, id), ...over });

  assert.deepEqual(linesOf(of('statuses:jira:in review'), 1), [['On create and update', 'Pending (3)', 'not used: row 2 comes first', 'Row 3', false]]);
  assert.deepEqual(linesOf(of('statuses:fresh:3'), 1), [
    ['On create', 'In Progress', 'not used: row 1 is the default for new tickets', 'Row 2', false],
    ['On create', 'In Review', 'not used: row 1 is the default for new tickets', 'Row 3', false],
    ['On update', 'In Progress', '', 'Row 2', true], ['On update', 'In Review', '', 'Row 3', true]]);
  // The row of Backlog runs only the other way: it does not count as a row for the way to Freshservice.
  assert.deepEqual(linesOf(of('statuses:jira:backlog'), 0), [
    ['On create', 'Open (2)', 'the default for new tickets', 'Row 1', true],
    ['On update', 'No change', 'no Jira → Freshservice row for this status: the Freshservice status stays as it is', '', false]]);

  // Without rows the engine reads keywords in the name.
  const keyword = build({ ...valueInput({ name: '', kind: 'statuses', rows: [] }, 'update', true, 'statuses:jira:in review') });
  assert.deepEqual(linesOf(keyword, 0), [['On create and update', 'Pending (3)', 'no Jira → Freshservice row: the name contains "review"', '', true]]);

  // Every status already arrives by the default, so the row of another one into the same code is not listed as beaten.
  const shared = build(valueInput({ name: '', kind: 'statuses', rows: [row('To Do', 2, { isCreationDefault: true }), row('Backlog', 2)] }, 'create', true, 'statuses:fresh:2'));
  assert.deepEqual(linesOf(shared, 1).filter(([group]: string[]) => group === 'On create'), [['On create', 'Every Jira status', 'the default for new tickets', 'Row 1', true]]);
});

test('details of a one-way rule and of a value a field mapping owns; no note without a way back through the rows', () => {
  const pending = [row('In Progress', 3), row('In Review', 3)];
  const oneWay = build(valueInput({ name: '', kind: 'statuses', rows: pending, direction: 'JIRA_TO_FRESH' }, 'update', true, 'statuses:fresh:3'));
  assert.equal(oneWay.details.sections[0].note, 'The rule does not sync Freshservice → Jira.');
  assert.deepEqual(plain(oneWay.details.sections[0].groups), []);
  assert.equal(oneWay.details.merge, '');

  const owned = build(valueInput({ name: '', kind: 'statuses', rows: pending, fields: [mapping('status', 'cf_state', { direction: 'FRESH_TO_JIRA', syncOnCreate: false })] }, 'update', true, 'statuses:jira:in review'));
  assert.deepEqual(linesOf(owned, 1), [
    ['On create', 'Not written', 'the field mapping status ⟷ cf_state owns the status and does not write it here', 'Field row 1', false],
    ['On update', 'Set by a field mapping', 'status ⟷ cf_state; the rows of this matrix are not used', 'Field row 1', true]]);
  assert.equal(owned.details.merge, '');
});

test('a value only a built-in rule leads to is shown as missing, and never counted as a source', () => {
  // The Jira list has no To Do, which code 2 becomes without rows; no issue can hold it, so it is no source of Open.
  const input = { ...valueInput({ name: '', kind: 'statuses', rows: [] }, 'update', true, 'statuses:fresh:2'), jira: values('Backlog', 'Selected') };
  const diagram = build(input);
  assert.match(nodeOf(diagram, 'statuses:jira:to do').detail, /not in the loaded list/);
  assert.deepEqual(linesOf(diagram, 1).map((line: unknown[]) => line[1]), ['Backlog, Selected']);
  assert.match(diagram.details.merge, /^On update, 2 Jira statuses become Open \(2\): Backlog, Selected\. The other way Open \(2\) always gives To Do, so Backlog, Selected cannot be restored/);

  // Default statuses stand in for a list that is not loaded: they say nothing about a custom code.
  const custom = (freshDefaults: boolean) => nodeOf(build({ ...valueInput({ name: '', kind: 'statuses', rows: [row('On hold', 66)] }, 'update', true), freshDefaults }), 'statuses:fresh:66');
  assert.deepEqual([custom(true).label, custom(true).detail], ['Status 66', '66']);
  assert.equal(custom(false).detail, '66 · not in the loaded list');
});

test('details of a field: competing rows, default pairs, defaults for an empty value and property sources', () => {
  const rows = [mapping('customfield_1', 'subject', { direction: 'JIRA_TO_FRESH' }), mapping('customfield_2', 'cf_a', { defaultValueOnCreate: 'N/A', emptyFallback: 'none' }),
    mapping('customfield_3', 'custom_fields.cf_a', { direction: 'JIRA_TO_FRESH' }), mapping('status.statusCategory.name', 'cf_b', { direction: 'JIRA_TO_FRESH' }),
    mapping('summary', 'subject', { direction: 'FRESH_TO_JIRA' })];
  const of = (id: string, section: number, event: Event = 'update') => linesOf(build(fieldInput({ name: '', rows }, event, id)), section);
  const label = (id: string) => nodeOf(build(fieldInput({ name: '', rows }, 'update')), id).label;

  assert.deepEqual(of('fields:jira:customfield_2', 0).map((line: unknown[]) => line.slice(0, 1).concat(line.slice(2))), [
    ['On create', 'an empty value becomes "N/A"', 'Row 2', true], ['On update', 'an empty value becomes "none"', 'Row 2', true]]);
  assert.deepEqual(of('fields:jira:customfield_3', 0).map((line: unknown[]) => line.slice(2)), [['not written: row 2 already fills this field', 'Row 3', false]]);
  assert.deepEqual(of('fields:jira:customfield_3', 1), [['On create and update', 'Not sent', 'no row sends this field', '', false]].map(line => [line[0], 'No Freshservice field', '', '', false]));
  // Summary would go to the subject without a row, but row 1 fills it.
  assert.deepEqual(of('fields:jira:summary', 0), [['On create and update', label('fields:fresh:subject'), 'not written: row 1 decides about this field', 'Row 1', false]]);
  assert.deepEqual(of('fields:jira:priority', 0).map((line: unknown[]) => line.slice(2)), [['built in: the Priority matrix decides', '', true]]);
  // The node is the whole field; the row says which property it copies.
  assert.doesNotMatch(label('fields:jira:status'), /statusCategory/);
  assert.ok(of('fields:jira:status', 0).some((line: unknown[]) => line[2] === 'reads status.statusCategory.name' && line[3] === 'Row 4'));
});

test('a field keeps the name of the loaded list in every spelling a row can use', () => {
  const label = (jiraField: string, freshField: string, id: string) => nodeOf(build({ ...fieldInput({ name: '', rows: [mapping(jiraField, freshField)] }, 'update'),
    jira: [{ key: 'customfield_7', label: 'Site' }, { key: 'issuekey', label: 'Key' }, { key: 'summary', label: 'Summary' }],
    fresh: [{ key: 'cf_site', label: 'Office' }, { key: 'subject', label: 'Subject' }, { key: 'group_id', label: 'Group' }, { key: 'status', label: 'Status' }] }), id).label;
  for (const spelling of ['cf_site', 'custom_fields.cf_site']) assert.equal(label('customfield_7', spelling, 'fields:fresh:custom.cf_site'), 'Office', spelling);
  assert.equal(label('fields.customfield_7', 'cf_site', 'fields:jira:customfield_7'), 'Site');
  for (const spelling of ['key', 'issuekey', 'fields.issuekey']) assert.equal(label(spelling, 'cf_site', 'fields:jira:key'), 'Key', spelling);
  assert.equal(label('title', 'title', 'fields:jira:summary'), 'Summary');
  assert.equal(label('title', 'title', 'fields:fresh:subject'), 'Subject');
  assert.equal(label('summary', 'groupid', 'fields:fresh:standard.group_id'), 'Group');
  // A custom field called status is not the ticket status.
  assert.equal(label('summary', 'custom_fields.status', 'fields:fresh:custom.status'), 'custom_fields.status');
});

test('a row that is not used still connects its two values: the line, the box and the details agree', () => {
  // No built-in rule leads to code 6, so the second row is its only link.
  const rows = [row('In Progress', 3), row('In Progress', 6), row('Done', 5)];
  const diagram = build(valueInput({ name: '', kind: 'statuses', rows, direction: 'JIRA_TO_FRESH' }, 'update', true, 'statuses:fresh:6'));
  assert.deepEqual(linesOf(diagram, 1), [['On create and update', 'In Progress', 'not used: row 1 comes first', 'Row 2', false]]);
  const line = diagram.edges.find(edge => edge.jiraId === 'statuses:jira:in progress' && edge.freshId === 'statuses:fresh:6')!;
  assert.deepEqual([line.toFresh, line.dimmed, line.selected], ['unused', false, false]);
  assert.equal(nodeOf(diagram, 'statuses:jira:in progress').dimmed, false);
  assert.ok(['statuses:jira:done', 'statuses:fresh:3', 'statuses:fresh:5'].every(id => nodeOf(diagram, id).dimmed), 'the values without a line to it');
});

test('only option rows with a value count as translating', () => {
  const how = (...valueMapping: Array<{ from: string; to: string }>) =>
    itemsOf(build(fieldInput({ name: '', rows: [mapping('customfield_1', 'cf_a', { valueMapping })] }, 'update', 'fields:jira:customfield_1')), 'update')[0].how;
  assert.equal(how({ from: '', to: '' }, { from: ' ', to: '' }), '');
  assert.equal(how({ from: 'A', to: 'B' }, { from: '', to: '' }), '1 option row translates the value');
  // An option mapped to nothing does change the value: it empties the field.
  assert.equal(how({ from: 'A', to: 'B' }, { from: 'C', to: '' }), '2 option rows translate the value');
});

test('the text for screen readers names the selection and the result of the chosen event', () => {
  const rows = [row('To Do', 2, { isCreationDefault: true }), row('In Review', 3)];
  const status = (event: Event, direction?: SyncDirection) => build(valueInput({ name: '', kind: 'statuses', rows, direction }, event, true, 'statuses:jira:in review')).status;
  assert.equal(status('create'), 'Jira status In Review. On create: Open (2), the default for new tickets, row 1.');
  assert.equal(status('update'), 'Jira status In Review. On update: Pending (3), row 2.');
  assert.equal(status('update', 'FRESH_TO_JIRA'), 'Jira status In Review. The rule does not sync Jira → Freshservice.');
});

test('a rule with hundreds of field rows is laid out at once', () => {
  // The owner of a field is looked up once per row and event; a lookup per pair of rows took about 25 s here.
  const rows = Array.from({ length: 400 }, (_unused, index) => mapping(`customfield_${index}`, `cf_${index}`));
  const started = performance.now();
  assert.equal(build(fieldInput({ name: '', rows }, 'update')).edges.filter(edge => !edge.implied).length, 400);
  assert.ok(performance.now() - started < 5000);
});

const overlaps = (a: Box, b: Box) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

test('layout: columns do not overlap, lines end at the edge of their nodes, the same input gives the same diagram', () => {
  for (const [name, input] of DRAWN) {
    const plainDiagram = build(input);
    assert.deepEqual(plain(build(input)), plain(plainDiagram), `${name}: deterministic`);
    assert.equal(plainDiagram.nodes.filter(n => n.tabStop).length, plainDiagram.nodes.length ? 1 : 0, `${name}: one tab stop`);
    for (const selectedId of ['', ...plainDiagram.nodes.map(n => n.id)]) {
      const at = `${name}, selected ${selectedId || 'nothing'}`;
      const diagram = build({ ...input, selectedId });
      const position = (d: Diagram) => plain(d.nodes.map(n => [n.id, n.x, n.y, n.width, n.height]));
      assert.deepEqual(position(diagram), position(plainDiagram), `${at}: no node moves`);
      assert.deepEqual([diagram.width, diagram.height], [plainDiagram.width, plainDiagram.height], at);
      assert.deepEqual(plain(diagram.edges.filter(e => !e.implied).map(e => e.d)), plain(plainDiagram.edges.filter(e => !e.implied).map(e => e.d)), `${at}: no line moves`);
      assert.equal(diagram.nodes.filter(n => n.tabStop).length, diagram.nodes.length ? 1 : 0, `${at}: one tab stop`);
      assert.deepEqual(plain(diagram.nodes.filter(n => n.selected).map(n => n.id)), selectedId ? [selectedId] : [], at);
      assert.equal(Boolean(diagram.status), selectedId !== '', at);
      for (const [i, a] of diagram.nodes.entries()) {
        assert.ok(a.x >= 0 && a.y >= 0 && a.x + a.width <= diagram.width && a.y + a.height <= diagram.height, `${at}: ${a.id} inside the canvas`);
        for (const b of diagram.nodes.slice(i + 1)) assert.ok(!overlaps(a, b), `${at}: ${a.id} overlaps ${b.id}`);
      }
      for (const edge of diagram.edges) {
        const line = `${at}: ${edge.jiraId} / ${edge.freshId}`;
        const [jira, fresh] = [nodeOf(diagram, edge.jiraId), nodeOf(diagram, edge.freshId)];
        const [, x1, y1] = /^M (\S+) (\S+) H /.exec(edge.d)!.map(Number);
        const [, y2, x2] = /, \S+ (\S+) H (\S+)$/.exec(edge.d)!.map(Number);
        assert.equal(x1, jira.x + jira.width, line);
        assert.equal(x2, fresh.x, line);
        assert.ok(y1 > jira.y && y1 < jira.y + jira.height, `${line}: starts in its node (${y1})`);
        assert.ok(y2 > fresh.y && y2 < fresh.y + fresh.height, `${line}: ends in its node (${y2})`);
        const tips = [...(edge.toFresh === 'none' ? [] : [`M ${x2} ${y2} `]), ...(edge.toJira === 'none' ? [] : [`M ${x1} ${y1} `])];
        assert.deepEqual(plain(edge.arrows.map((arrow, i) => arrow.d.startsWith(tips[i]))), tips.map(() => true), `${line}: arrowheads at the ends`);
      }
    }
  }
});

test('the tab stop follows the focus, then the selection, then the first node', () => {
  const input = valueInput(PENDING, 'create', true);
  const stop = (over: object) => build({ ...input, ...over }).nodes.find(n => n.tabStop)!.id;
  assert.equal(stop({}), build(input).nodes[0].id);
  assert.equal(stop({ selectedId: 'statuses:fresh:3' }), 'statuses:fresh:3');
  assert.equal(stop({ selectedId: 'statuses:fresh:3', focusId: 'statuses:jira:done' }), 'statuses:jira:done');
  assert.equal(stop({ selectedId: 'gone', focusId: 'gone too' }), build(input).nodes[0].id);
  assert.equal(build({ ...input, selectedId: 'gone' }).details.title, '');
});

test('mappingDiagramNeighbour: up and down in the column, left and right across, null at the ends', () => {
  // Done has two lines, and only the second one is used.
  const diagram = build(valueInput({ name: '', kind: 'statuses', rows: [row('Done', 5, F2J), row('Done', 4), row('To Do', 2)] }, 'update', true));
  const move = (id: string, key: string): string | null => web.mappingDiagramNeighbour(diagram, id, key);
  for (const side of ['jira', 'fresh'] as const) {
    const column = diagram.nodes.filter(n => n.side === side);
    column.forEach((node, i) => {
      assert.equal(move(node.id, 'ArrowDown'), column[i + 1]?.id ?? null, `down from ${node.id}`);
      assert.equal(move(node.id, 'ArrowUp'), column[i - 1]?.id ?? null, `up from ${node.id}`);
      assert.equal(move(node.id, side === 'jira' ? 'ArrowLeft' : 'ArrowRight'), null, `out of the diagram from ${node.id}`);
      assert.equal(move(node.id, 'Enter'), null);
    });
  }
  assert.equal(move('statuses:jira:done', 'ArrowRight'), 'statuses:fresh:4');
  assert.equal(move('statuses:fresh:4', 'ArrowLeft'), 'statuses:jira:done');
  assert.equal(move('statuses:fresh:5', 'ArrowLeft'), 'statuses:jira:done');
  assert.equal(move('statuses:jira:to do', 'ArrowRight'), 'statuses:fresh:2');
  // No line: the node of the other column nearest in height.
  const lone = nodeOf(diagram, 'statuses:jira:backlog');
  assert.ok(!diagram.edges.some(edge => edge.jiraId === lone.id));
  const distances = diagram.nodes.filter(n => n.side === 'fresh').map(n => Math.abs(n.y - lone.y));
  const next = nodeOf(diagram, move(lone.id, 'ArrowRight')!);
  assert.deepEqual([next.side, Math.abs(next.y - lone.y)], ['fresh', Math.min(...distances)]);
  assert.equal(move('gone', 'ArrowDown'), null);
});

test('buildMappingDiagram does not change its input', () => {
  const freeze = <T>(value: T): T => {
    if (value && typeof value === 'object') Object.values(value).forEach(freeze);
    return Object.freeze(value);
  };
  for (const [name, source] of DRAWN) {
    const input = freeze(structuredClone(source));
    const before = JSON.stringify(input);
    for (const selectedId of ['', ...build(input).nodes.map(n => n.id)]) build(freeze({ ...input, selectedId }));
    assert.equal(JSON.stringify(input), before, name);
  }
});

test('drawMappingDiagram: one group a line, classes, selected lines on top, unused arrowheads, no style attribute', () => {
  const scenario: ValueScenario = { name: '', kind: 'statuses', rows: [row('In Progress', 3), row('In Review', 3), row('Done', 4)] };
  const diagram = build(valueInput(scenario, 'create', true, 'statuses:jira:in review'));
  const withImplied = build(valueInput(scenario, 'create', true, 'statuses:jira:backlog'));
  const svg = new FakeElement('svg');
  svg.appendChild(new FakeElement('stale'));

  web.drawMappingDiagram(svg, diagram.edges);
  assert.deepEqual(svg.children.map(g => g.name), ['g', 'g', 'g']);
  // The selected line comes last; the others keep their order.
  const expected = [diagram.edges[0], diagram.edges[2], diagram.edges[1]];
  assert.deepEqual(svg.children.map(g => g.children[0].attrs.d), expected.map(edge => edge.d));
  assert.deepEqual(svg.children.map(g => g.attrs.class), ['topology-edge is-dimmed', 'topology-edge is-dimmed', 'topology-edge is-selected']);
  assert.deepEqual(svg.children[2].children.map(p => [p.name, p.attrs.class]), [
    ['path', 'topology-edge-line'], ['path', 'topology-edge-arrow'], ['path', 'topology-edge-arrow is-unused'],
  ]);
  assert.deepEqual(svg.children[2].children.slice(1).map(p => p.attrs.d), plain(diagram.edges[1].arrows.map(a => a.d)));

  const before = JSON.stringify(withImplied.edges);
  web.drawMappingDiagram(svg, withImplied.edges);
  assert.equal(svg.children.length, withImplied.edges.length, 'a redraw replaces the lines');
  assert.equal(svg.children.at(-1)!.attrs.class, 'topology-edge is-selected is-implied');
  assert.equal(JSON.stringify(withImplied.edges), before, 'drawing does not reorder the model');
  const elements = (element: FakeElement): FakeElement[] => [element, ...element.children.flatMap(elements)];
  assert.ok(elements(svg).every(element => !('style' in element.attrs)));
});
