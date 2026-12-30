// The mapping diagram of the rule editor (JFSHD-183): the values or fields of both sides in two columns, one line per mapping
// row, and for a selected one what the sync makes of it on create and on update. It computes no mapping of its own:
// - statuses and priorities: the explain… functions of src/services/sync/statusPriorityRules.ts, which the handlers and the
//   rule preview use through statusPriorityMapping.ts;
// - field rows: findPreferredFieldMapping (src/services/sync/fieldMapping.ts), whose answer is the row mapCustomFieldsJiraToFresh
//   and mapCustomFieldsFreshToJira take the value from; it also says when a field mapping replaces the status or priority rows
//   (resolveJiraToFreshValues and resolveFreshToJiraValues in ruleMapping.ts). Which row writes a field with conditions is
//   known only for a record, so every row of possibleWriters counts as used, with what it depends on.
// This module is the model, the layout and the drawing of the lines. It makes no request, keeps no state and changes no row.
import { findPreferredFieldMapping, freshTargetField, isJiraIssueKeyField, jiraTargetField, mappingCondition, possibleWriters } from '../services/sync/fieldMapping.js';
import { explainFreshPriorityToJira, explainFreshStatusToJira, explainJiraPriorityToFresh, explainJiraStatusToFresh, type ResolvedWithVia } from '../services/sync/statusPriorityRules.js';
import { describeTriggerFilters } from '../services/sync/triggerFilterText.js';
import type { FieldMapping, IntegrationRule } from '../types/index.js';
import { arrowhead, curve, num, TOPOLOGY_EDGE_CLASSES, type TopologyBox } from './topology.js';

/** What a diagram shows; the names are those of the editor stages. */
export type DiagramKind = 'statuses' | 'priorities' | 'fields';
export type DiagramSide = 'jira' | 'fresh';
/** Whether the other record is being created or exists already. */
export type DiagramEvent = 'create' | 'update';
type Direction = 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';

/** A value or field of one side as Jira or Freshworks lists it: the name of a Jira status or priority, a code, a field id. */
export interface DiagramValue {
  key: string;
  label: string;
}

export interface DiagramInput {
  kind: DiagramKind;
  event: DiagramEvent;
  /** The selected node and the one that last had the focus; '' for none, and one the diagram does not hold counts as none. */
  selectedId: string;
  focusId: string;
  /** The edited rule as the form holds it. A row without a value on both sides is left out: the save refuses it. */
  rule: {
    direction?: string;
    statusMappings?: Array<{ jiraStatus?: string; freshStatus?: unknown; direction?: string; isCreationDefault?: boolean }>;
    priorityMappings?: Array<{ jiraPriority?: string; freshPriority?: unknown; direction?: string }>;
    fieldMappings?: Array<{ jiraField?: string; freshField?: string; direction?: string }>;
  };
  /** The loaded lists, [] while unknown. Every status and priority of them is a node; of the fields only the mapped ones are, and the lists name them. */
  jira: DiagramValue[];
  fresh: DiagramValue[];
  /** `fresh` holds the default statuses because none are loaded: a value outside them is not reported as missing. */
  freshDefaults?: boolean;
  /** The Freshworks product of the rule's connection. */
  freshName: string;
}

/** A row of the table view, as the details lead to it. */
export interface DiagramRow {
  stage: DiagramKind;
  /** Position in the form, from 0. */
  index: number;
  /** `Row 3`, or `Field row 3` when it is a row of another stage. */
  label: string;
  /** DOM id of the row in the table. */
  focusId: string;
}

export interface DiagramNode extends TopologyBox {
  id: string;
  side: DiagramSide;
  key: string;
  label: string;
  /** The second line: a code or field id, and what is special about the value. */
  detail: string;
  /** A mapping row names it. */
  mapped: boolean;
  selected: boolean;
  /** Not connected to the selected node. */
  dimmed: boolean;
  /** The one tab stop of the diagram (roving tabindex). */
  tabStop: boolean;
  ariaLabel: string;
}

/** An arrowhead: the sync uses the line in this direction, the row allows it but is not used, or there is none. */
export type DiagramArrow = 'used' | 'unused' | 'none';

export interface DiagramEdge {
  jiraId: string;
  freshId: string;
  toFresh: DiagramArrow;
  toJira: DiagramArrow;
  /** No row joins the two: a built-in rule or the default for new tickets does. */
  implied: boolean;
  selected: boolean;
  dimmed: boolean;
  /** SVG path data of the line and of its arrowheads. */
  d: string;
  arrows: Array<{ d: string; used: boolean }>;
}

/** One answer of the details: a value or field of the other side, how it comes about, and the row that decides. */
export interface DiagramItem {
  value: string;
  how: string;
  row: DiagramRow | null;
  used: boolean;
}

export interface DiagramSection {
  title: string;
  /** Says why there is nothing to list; '' otherwise. */
  note: string;
  groups: Array<{ label: string; items: DiagramItem[] }>;
}

export interface MappingDiagram {
  width: number;
  height: number;
  nodes: DiagramNode[];
  edges: DiagramEdge[];
  /** The selected node in words; title '' when none is selected. */
  details: { title: string; sections: DiagramSection[]; merge: string };
  /** What a screen reader is told about the selection; '' for none. */
  status: string;
  /** Rows left out because they are not filled in: `Row 3 is not filled in yet and left out.`; '' for none. */
  incomplete: string;
}

/** Sizes in CSS pixels. */
const SIZE = { padding: 8, nodeWidth: 232, columnGap: 176, nodeHeight: 44, nodeGap: 8, port: 12 } as const;

const DIRECTIONS: Direction[] = ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'];
const EVENTS: DiagramEvent[] = ['create', 'update'];
const EVENT_LABELS: Record<DiagramEvent, string> = { create: 'On create', update: 'On update' };
const NOUNS: Record<DiagramKind, [one: string, many: string]> = { statuses: ['status', 'statuses'], priorities: ['priority', 'priorities'], fields: ['field', 'fields'] };
const ROW_IDS: Record<DiagramKind, string> = { statuses: 'wizard-status-row-', priorities: 'wizard-priority-row-', fields: 'wizard-field-row-' };
const NEW_TICKET_DEFAULT = 'the default for new tickets';

/** The fields the sync writes without a row (Project Pitfalls §31), by the names of `jiraTargetField` and `freshTargetField`. */
const DEFAULT_PAIRS = [
  { jira: 'summary', fresh: 'subject', freshField: 'subject', how: 'built in, no row needed' },
  { jira: 'description', fresh: 'description', freshField: 'description', how: 'built in, no row needed' },
  { jira: 'status', fresh: 'standard.status', freshField: 'status', how: 'built in: the Status matrix decides' },
  { jira: 'priority', fresh: 'standard.priority', freshField: 'priority', how: 'built in: the Priority matrix decides' },
  { jira: 'assignee', fresh: 'standard.responder_id', freshField: 'responder_id', how: 'built in: the assignee settings in Features decide' }
];

/** Whether a rule or row direction (BIDIRECTIONAL when unset) includes `direction`. */
const syncs = (own: string | undefined, direction: Direction): boolean => own !== (direction === 'JIRA_TO_FRESH' ? 'FRESH_TO_JIRA' : 'JIRA_TO_FRESH');
const sourceSide = (direction: Direction): DiagramSide => direction === 'JIRA_TO_FRESH' ? 'jira' : 'fresh';
const filled = (value: unknown): boolean => String(value ?? '').trim() !== '';
const isCode = (value: unknown): boolean => filled(value) && Number.isInteger(Number(value)) && Number(value) > 0;
/** The Jira field a mapping writes, as `mapCustomFieldsFreshToJira` tells its owners apart. */
const jiraOwnerKey = (field: string): string => {
  const target = jiraTargetField(field);
  return target === 'title' ? 'summary' : isJiraIssueKeyField(field) ? 'key' : target;
};
/** At most six names, then how many more there are. */
const listed = (names: string[]): string => names.length > 6 ? `${names.slice(0, 6).join(', ')} and ${names.length - 6} more` : names.join(', ');

const nodeId = (kind: DiagramKind, side: DiagramSide, key: string): string => `${kind}:${side}:${kind !== 'fields' && side === 'jira' ? key.toLowerCase() : key}`;

/** A filled in row; `mapping` only for a field row, trimmed as the save trims it. */
interface Row { index: number; direction?: string; jira: string; fresh: string; isCreationDefault?: boolean; mapping?: FieldMapping }

/** What the sync does with one value or field of a side in one direction and event. */
interface Flow {
  direction: Direction;
  event: DiagramEvent;
  from: string;
  /** null when no value of the other side comes out; `value` then says so. */
  to: string | null;
  value: string;
  how: string;
  row: DiagramRow | null;
  used: boolean;
  /** A field mapping decides instead of the status or priority rows. */
  owned: boolean;
}

/** `unknown`: neither a row nor the loaded list has the value, only a built-in rule leads to it, so no record holds it. */
interface NodeDraft { id: string; side: DiagramSide; key: string; label: string; detail: string; mapped: boolean; unknown: boolean }

/** The nodes in the order they were added: those of the rows first, so the lines cross little. */
class Board {
  readonly nodes: NodeDraft[] = [];
  /** The names of the loaded lists by node key, so a field is found in every spelling a row can use (`cf_x`, `custom_fields.cf_x`). */
  private readonly names: Record<DiagramSide, Map<string, string>>;

  constructor(private readonly input: DiagramInput) {
    const named = (side: DiagramSide, keyOf: (field: string) => string) =>
      new Map([...input[side]].reverse().map(value => [(input.kind === 'fields' ? keyOf(value.key) : value.key).toLowerCase(), value.label]));
    this.names = { jira: named('jira', jiraOwnerKey), fresh: named('fresh', freshTargetField) };
  }

  add(side: DiagramSide, key: string, name: string, mapped = false): string {
    const { kind } = this.input;
    const id = nodeId(kind, side, key);
    const known = this.nodes.find(node => node.id === id);
    if (known) {
      known.mapped ||= mapped;
      return id;
    }
    const label = this.names[side].get(key.toLowerCase());
    const missing = kind !== 'fields' && this.names[side].size > 0 && label === undefined && !(side === 'fresh' && this.input.freshDefaults);
    const code = kind === 'fields' ? name : side === 'fresh' ? key : '';
    this.nodes.push({ id, side, key, label: label ?? (side === 'fresh' && kind !== 'fields' ? `${kind === 'statuses' ? 'Status' : 'Priority'} ${key}` : name), detail: [code, missing ? 'not in the loaded list' : ''].filter(Boolean).join(' · '), mapped, unknown: missing && !mapped });
    return id;
  }

  node(id: string): NodeDraft { return this.nodes.find(node => node.id === id)!; }

  /** A node as the texts name it: `Pending (3)`, `In Review`, `Summary`. */
  name(id: string): string {
    const node = this.node(id);
    return node.side === 'fresh' && this.input.kind !== 'fields' ? `${node.label} (${node.key})` : node.label;
  }
}

function rowRef(stage: DiagramKind, index: number, kind: DiagramKind): DiagramRow {
  return { stage, index, label: `${stage === kind ? 'Row' : 'Field row'} ${index + 1}`, focusId: ROW_IDS[stage] + index };
}

function fieldRows(rule: DiagramInput['rule']): Row[] {
  return (rule.fieldMappings ?? []).flatMap((row, index) => {
    if (!filled(row.jiraField) || !filled(row.freshField)) return [];
    const mapping = { ...row, jiraField: row.jiraField!.trim(), freshField: row.freshField!.trim() } as FieldMapping;
    return [{ index, direction: row.direction, jira: jiraOwnerKey(mapping.jiraField), fresh: freshTargetField(mapping.freshField), mapping }];
  });
}

function completeRows(kind: DiagramKind, rule: DiagramInput['rule']): Row[] {
  if (kind === 'fields') return fieldRows(rule);
  const rows = kind === 'statuses'
    ? (rule.statusMappings ?? []).map(row => ({ jira: row.jiraStatus, fresh: row.freshStatus, direction: row.direction, isCreationDefault: row.isCreationDefault }))
    : (rule.priorityMappings ?? []).map(row => ({ jira: row.jiraPriority, fresh: row.freshPriority, direction: row.direction }));
  return rows.flatMap((row, index) => filled(row.jira) && isCode(row.fresh)
    ? [{ ...row, index, jira: row.jira!.trim(), fresh: String(Number(row.fresh)) }] : []);
}

/** The flows of the status or priority matrix. Adds the nodes: the rows, the loaded lists and what the built-in rules lead to. */
function valueFlows(input: DiagramInput, rows: Row[], board: Board): Flow[] {
  const { kind, freshName } = input;
  const statuses = kind === 'statuses';
  const add = (side: DiagramSide, value: string, mapped = false) => board.add(side, value, value, mapped);
  for (const row of rows) { add('jira', row.jira, true); add('fresh', row.fresh, true); }
  for (const value of input.jira) add('jira', value.key);
  for (const value of input.fresh) add('fresh', value.key);

  const rule = {
    statusMappings: rows.map(row => ({ jiraStatus: row.jira, freshStatus: row.fresh, direction: row.direction, isCreationDefault: row.isCreationDefault })),
    priorityMappings: rows.map(row => ({ jiraPriority: row.jira, freshPriority: row.fresh, direction: row.direction }))
  } as unknown as IntegrationRule;
  const explain = (node: NodeDraft, isCreate: boolean): ResolvedWithVia<string | number | undefined> => {
    if (node.side === 'jira') return statuses ? explainJiraStatusToFresh(node.label, rule, isCreate) : explainJiraPriorityToFresh(node.label, rule);
    return statuses ? explainFreshStatusToJira(Number(node.key), rule, isCreate) : explainFreshPriorityToJira(Number(node.key), rule);
  };

  const mappings = fieldRows(input.rule);
  const flows: Flow[] = [];
  // The list grows while it is read: a built-in rule can lead to a value that neither a row nor the loaded list names.
  for (const node of board.nodes) {
    const direction: Direction = node.side === 'jira' ? 'JIRA_TO_FRESH' : 'FRESH_TO_JIRA';
    if (!syncs(input.rule.direction, direction)) continue;
    const [source, target] = node.side === 'jira' ? ['Jira', freshName] : [freshName, 'Jira'];
    // A row of the other direction can name the value too, so the direction is part of the reason.
    const noRow = `no ${source} → ${target} row`;
    for (const event of EVENTS) {
      const isCreate = event === 'create';
      const base = { direction, event, from: node.id };
      const field = statuses ? 'status' : 'priority';
      const into = (m: FieldMapping): boolean => direction === 'JIRA_TO_FRESH' ? freshTargetField(m.freshField) === `standard.${field}` : jiraTargetField(m.jiraField) === field;
      const all = mappings.map(row => row.mapping!);
      const owner = findPreferredFieldMapping(all, direction, isCreate, into);
      if (owner) {
        const active = syncs(owner.direction, direction) && (isCreate ? owner.syncOnCreate : owner.syncOnUpdate) !== false;
        const pairOf = (m: FieldMapping): string => `${m.jiraField} ⟷ ${m.freshField}`;
        const writers = possibleWriters(all, direction, isCreate, into);
        const conditionOf = (m: FieldMapping): string => mappingCondition(m, direction).length ? ` only when ${describeTriggerFilters(mappingCondition(m, direction))}` : '';
        const onlyIf = writers.every(conditionOf) ? `; nothing is written when ${writers.length === 1 ? 'its condition is not met' : 'none of the conditions is met'}` : '';
        flows.push({ ...base, to: null, used: active, owned: true, row: rowRef('fields', mappings.find(row => row.mapping === owner)!.index, kind),
          value: active ? 'Set by a field mapping' : 'Not written',
          how: active ? `${writers.map(m => pairOf(m) + conditionOf(m)).join(', otherwise ')}; the rows of this matrix are not used${onlyIf}` : `the field mapping ${pairOf(owner)} owns the ${field} and does not write it here` });
        continue;
      }
      const { value, via } = explain(node, isCreate);
      const position = /#(\d+)/.exec(via)?.[1];
      const row = position ? rowRef(kind, rows[Number(position) - 1].index, kind) : null;
      if (value === undefined) {
        flows.push({ ...base, to: null, used: false, owned: false, row, value: 'No change',
          how: isCreate ? `${noRow} and no built-in default: the new issue keeps the first status of its workflow` : `${noRow} for this ${field}: the ${target} ${field} stays as it is` });
        continue;
      }
      const to = add(node.side === 'jira' ? 'fresh' : 'jira', String(value));
      const keyword = /^heuristic \((.*)\)$/.exec(via)?.[1];
      flows.push({ ...base, to, used: true, owned: false, row, value: board.name(to),
        how: via.startsWith('creation default') ? NEW_TICKET_DEFAULT : row ? '' : keyword ? `${noRow}: the name contains ${keyword}` : `${noRow}: built-in default` });
    }
  }
  return flows;
}

/** What a field row does to the value on its way, for its line in the details. */
function fieldExtras(mapping: FieldMapping, direction: Direction, event: DiagramEvent): string {
  const jiraField = mapping.jiraField.replace(/^fields\./, '');
  // The node is the whole field, which is what Freshworks -> Jira writes; Jira -> Freshworks copies only the property.
  const property = direction === 'JIRA_TO_FRESH' && jiraField !== jiraTargetField(jiraField) ? `reads ${jiraField}` : '';
  const empty = event === 'create' ? mapping.defaultValueOnCreate ?? mapping.emptyFallback : mapping.emptyFallback;
  const options = (mapping.valueMapping ?? []).filter(option => filled(option.from) || filled(option.to)).length;
  return [property, filled(empty) ? `an empty value becomes "${empty}"` : '', options ? `${options} option ${options === 1 ? 'row translates' : 'rows translate'} the value` : ''].filter(Boolean).join('; ');
}

/** What a used row depends on: the rows before it that have a condition (`earlier`, their numbers) and its own. */
function conditionText(mapping: FieldMapping, direction: Direction, earlier: number[]): string {
  const own = mappingCondition(mapping, direction);
  const numbers = earlier.length > 1 ? `${earlier.slice(0, -1).join(', ')} and ${earlier[earlier.length - 1]}` : String(earlier[0]);
  return [earlier.length ? `when the ${earlier.length === 1 ? 'condition of row' : 'conditions of rows'} ${numbers} ${earlier.length === 1 ? 'is' : 'are'} not met` : '',
    own.length ? `only when ${describeTriggerFilters(own)}` : ''].filter(Boolean).join('; ');
}

/** The flows of the field rows and of the fields that sync without a row. Adds the nodes of both. */
function fieldFlows(input: DiagramInput, rows: Row[], board: Board): Flow[] {
  const flows: Flow[] = [];
  const mappings = rows.map(row => row.mapping!);
  for (const row of rows) {
    const { jiraField, freshField } = row.mapping!;
    // Named by the field itself, whatever spelling the row uses (`status.name`, `title`); the key has two ids in Jira.
    board.add('jira', row.jira, row.jira === 'key' ? jiraField.replace(/^fields\./, '') : row.jira, true);
    board.add('fresh', row.fresh, row.fresh.startsWith('custom.') ? freshField : row.fresh.replace('standard.', ''), true);
  }
  const ends = (jira: string, fresh: string, direction: Direction) => {
    const [jiraId, freshId] = [nodeId('fields', 'jira', jira), nodeId('fields', 'fresh', fresh)];
    return direction === 'JIRA_TO_FRESH' ? { from: jiraId, to: freshId } : { from: freshId, to: jiraId };
  };
  const displaced: Flow[] = [];
  for (const direction of DIRECTIONS.filter(d => syncs(input.rule.direction, d))) {
    for (const event of EVENTS) {
      const isCreate = event === 'create';
      const into = (jira: string, fresh: string) => (m: FieldMapping): boolean =>
        direction === 'JIRA_TO_FRESH' ? freshTargetField(m.freshField) === fresh : jiraOwnerKey(m.jiraField) === jira;
      const ownerOf = (jira: string, fresh: string): Row | undefined => {
        const owner = findPreferredFieldMapping(mappings, direction, isCreate, into(jira, fresh));
        return owner && rows[mappings.indexOf(owner)];
      };
      const push = (list: Flow[], jira: string, fresh: string, row: Row | null, used: boolean, how: string) => {
        const { from, to } = ends(jira, fresh, direction);
        list.push({ direction, event, from, to, value: '', how, row: row && rowRef('fields', row.index, 'fields'), used, owned: false });
      };
      for (const row of rows) {
        const mapping = row.mapping!;
        // The issue key is never written, so such a row has no way back.
        if (!syncs(mapping.direction, direction) || (direction === 'FRESH_TO_JIRA' && row.jira === 'key')) continue;
        const writers = possibleWriters(mappings, direction, isCreate, into(row.jira, row.fresh));
        const place = writers.indexOf(mapping);
        // A row that is on and not among the writers stands behind the last of them, which has no condition.
        const reason = (isCreate ? mapping.syncOnCreate : mapping.syncOnUpdate) === false ? `Sync on ${event} is off`
          : place < 0 ? `row ${rows[mappings.indexOf(writers[writers.length - 1])].index + 1} already fills this field` : '';
        push(flows, row.jira, row.fresh, row, !reason, reason ? `not written: ${reason}`
          : [conditionText(mapping, direction, writers.slice(0, place).map(m => rows[mappings.indexOf(m)].index + 1)), fieldExtras(mapping, direction, event)].filter(Boolean).join('; '));
      }
      for (const pair of DEFAULT_PAIRS) {
        const owner = ownerOf(pair.jira, pair.fresh);
        if (!owner) {
          board.add('jira', pair.jira, pair.jira);
          board.add('fresh', pair.fresh, pair.freshField);
          push(flows, pair.jira, pair.fresh, null, true, pair.how);
        } else if (owner.jira !== pair.jira || owner.fresh !== pair.fresh || !syncs(owner.direction, direction)) {
          push(displaced, pair.jira, pair.fresh, owner, false, `not written: row ${owner.index + 1} decides about this field`);
        }
      }
    }
  }
  // A field that would sync without a row is explained only where the diagram shows both ends anyway.
  const shown = new Set(board.nodes.map(node => node.id));
  flows.push(...displaced.filter(flow => shown.has(flow.from) && shown.has(flow.to!)));
  for (const flow of flows) flow.value = board.name(flow.to!);
  return flows;
}

type EdgeDraft = Omit<DiagramEdge, 'd' | 'arrows' | 'selected' | 'dimmed'>;

/** One line per row, and the lines without a row: always for fields, for statuses and priorities only those of the selected value. */
function edgesOf(input: DiagramInput, rows: Row[], flows: Flow[], selectedId: string): EdgeDraft[] {
  const { kind, event } = input;
  const now = flows.filter(flow => flow.event === event && flow.used && flow.to !== null);
  const drawn = new Set<Flow>();
  const edges = rows.map((row): EdgeDraft => {
    const [jiraId, freshId] = [nodeId(kind, 'jira', row.jira), nodeId(kind, 'fresh', row.fresh)];
    const arrow = (direction: Direction): DiagramArrow => {
      if (!syncs(input.rule.direction, direction) || !syncs(row.direction, direction) || (kind === 'fields' && direction === 'FRESH_TO_JIRA' && row.jira === 'key')) return 'none';
      const from = direction === 'JIRA_TO_FRESH' ? jiraId : freshId;
      const flow = now.find(f => f.direction === direction && f.from === from && f.row?.stage === kind && f.row.index === row.index);
      if (flow) drawn.add(flow);
      return flow ? 'used' : 'unused';
    };
    return { jiraId, freshId, toFresh: arrow('JIRA_TO_FRESH'), toJira: arrow('FRESH_TO_JIRA'), implied: false };
  });
  const implied = new Map<string, EdgeDraft>();
  for (const flow of now) {
    if (drawn.has(flow) || (kind !== 'fields' && flow.from !== selectedId && flow.to !== selectedId)) continue;
    const toFresh = flow.direction === 'JIRA_TO_FRESH';
    const [jiraId, freshId] = toFresh ? [flow.from, flow.to!] : [flow.to!, flow.from];
    const edge = implied.get(`${jiraId}\n${freshId}`) ?? { jiraId, freshId, toFresh: 'none', toJira: 'none', implied: true };
    edge[toFresh ? 'toFresh' : 'toJira'] = 'used';
    implied.set(`${jiraId}\n${freshId}`, edge);
  }
  return [...edges, ...implied.values()];
}

/** Items that read the same (same row, or no row and the same reason) as one, with their values listed. */
function joined(items: DiagramItem[], every: string): DiagramItem[] {
  const groups = new Map<string, DiagramItem[]>();
  for (const item of items) {
    const key = `${item.row?.focusId ?? ''}\n${item.how}`;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return [...groups.values()].map(group => ({ ...group[0], value: group[0].how === NEW_TICKET_DEFAULT ? every : listed(group.map(item => item.value)) }));
}

/** The selected node in words: what becomes of it, where it comes from, and what a shared value does to the way back. */
function detailsOf(input: DiagramInput, rows: Row[], board: Board, flows: Flow[], id: string): MappingDiagram['details'] {
  const { kind, freshName, rule } = input;
  const node = board.node(id);
  const [one, many] = NOUNS[kind];
  const sideName = (side: DiagramSide) => side === 'jira' ? 'Jira' : freshName;
  const other: DiagramSide = node.side === 'jira' ? 'fresh' : 'jira';
  const [out, back]: Direction[] = node.side === 'jira' ? ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] : ['FRESH_TO_JIRA', 'JIRA_TO_FRESH'];
  const at = (direction: Direction, event: DiagramEvent) => flows.filter(flow => flow.direction === direction && flow.event === event);
  const givenBy = (direction: Direction, event: DiagramEvent, to: string) => at(direction, event).filter(flow => flow.to === to && !board.node(flow.from).unknown);

  const sentAs = (event: DiagramEvent): DiagramItem[] => {
    const items = at(out, event).filter(flow => flow.from === id).map(({ value, how, row, used }) => ({ value, how, row, used }));
    return items.length ? items : [{ value: 'Not sent', how: `no row sends this ${one}`, row: null, used: false }];
  };
  const setBy = (event: DiagramEvent): DiagramItem[] => {
    const owner = at(back, event).find(flow => flow.owned);
    if (owner) return [{ value: owner.value, how: owner.how, row: owner.row, used: owner.used }];
    const items = [...givenBy(back, event, id).map(({ from, how, row, used }) => ({ value: board.name(from), how, row, used })), ...passedOver(event)];
    return items.length ? joined(items, `Every ${sideName(other)} ${one}`) : [{ value: `No ${sideName(other)} ${one}`, how: '', row: null, used: false }];
  };
  /** The rows of this status or priority that map it from the other side but lose to another row that gives the value there something else. */
  const passedOver = (event: DiagramEvent): DiagramItem[] => kind === 'fields' ? [] : rows.flatMap(row => {
    if (nodeId(kind, node.side, row[node.side]) !== id || !syncs(row.direction, back)) return [];
    const from = nodeId(kind, other, row[other]);
    const winner = at(back, event).find(flow => flow.from === from);
    if (!winner?.row || winner.row.index === row.index || winner.to === id) return [];
    return [{ value: board.name(from), how: `not used: row ${winner.row.index + 1} ${winner.how ? `is ${winner.how}` : 'comes first'}`, row: rowRef(kind, row.index, kind), used: false }];
  });
  const section = (title: string, direction: Direction, itemsOf: (event: DiagramEvent) => DiagramItem[]): DiagramSection => {
    if (!syncs(rule.direction, direction)) return { title, note: `The rule does not sync ${sideName(sourceSide(direction))} → ${sideName(sourceSide(direction) === 'jira' ? 'fresh' : 'jira')}.`, groups: [] };
    const [create, update] = EVENTS.map(event => ({ label: EVENT_LABELS[event], items: itemsOf(event) }));
    return { title, note: '', groups: JSON.stringify(create.items) === JSON.stringify(update.items) ? [{ ...create, label: 'On create and update' }] : [create, update] };
  };

  return {
    title: `${sideName(node.side)} ${one} ${board.name(id)}`,
    sections: [section(`Sent to ${sideName(other)} as`, out, sentAs), section(`Set from ${sideName(other)} by`, back, setBy)],
    merge: kind === 'fields' ? '' : mergeOf()
  };

  /** Several values of one side that an update turns into one of the other: what that one gives on the way back. */
  function mergeOf(): string {
    const shared = [{ to: id, there: back }, { to: at(out, 'update').find(flow => flow.from === id)?.to, there: out }]
      .map(({ to, there }) => ({ to, there, inputs: to ? givenBy(there, 'update', to).map(flow => flow.from) : [] }))
      .find(({ inputs }) => inputs.length > 1);
    if (!shared) return '';
    const { to, there, inputs } = shared;
    const wayBack = at(there === 'JIRA_TO_FRESH' ? 'FRESH_TO_JIRA' : 'JIRA_TO_FRESH', 'update').find(flow => flow.from === to);
    // Without a way back through this matrix there is nothing to lose.
    if (!wayBack || wayBack.owned) return '';
    const source = sideName(sourceSide(there));
    const names = `On update, ${inputs.length} ${source} ${many} become ${board.name(to!)}: ${listed(inputs.map(input => board.name(input)))}.`;
    if (!wayBack.to) return `${names} The other way ${board.name(to!)} leaves the ${source} ${one} as it is. This is allowed.`;
    const lost = inputs.filter(input => input !== wayBack.to).map(input => board.name(input));
    return `${names} The other way ${board.name(to!)} always gives ${board.name(wayBack.to)}, so ${listed(lost)} cannot be restored from it. This is allowed.`;
  }
}

/** Places the nodes in two columns and the lines between them; each line of a node has a place of its own on its side. */
function layOut(board: Board, edges: EdgeDraft[]): { boxes: Map<string, TopologyBox>; height: number; ends: Map<EdgeDraft, [number, number]> } {
  const order = new Map(board.nodes.map((node, index) => [node.id, index]));
  // A line that only a selection shows ends in the middle, so selecting moves nothing.
  const placed = edges.filter(edge => !edge.implied || edge.jiraId.startsWith('fields:'));
  const linesOf = (id: string) => placed.filter(edge => edge.jiraId === id || edge.freshId === id)
    .sort((a, b) => order.get(a.jiraId === id ? a.freshId : a.jiraId)! - order.get(b.jiraId === id ? b.freshId : b.jiraId)!);
  const boxes = new Map<string, TopologyBox>();
  let height = 0;
  for (const side of ['jira', 'fresh'] as const) {
    let y: number = SIZE.padding;
    for (const node of board.nodes.filter(n => n.side === side)) {
      const box = { x: side === 'jira' ? SIZE.padding : SIZE.padding + SIZE.nodeWidth + SIZE.columnGap, y, width: SIZE.nodeWidth, height: Math.max(SIZE.nodeHeight, SIZE.port * (linesOf(node.id).length + 1)) };
      boxes.set(node.id, box);
      y += box.height + SIZE.nodeGap;
    }
    height = Math.max(height, y - SIZE.nodeGap + SIZE.padding);
  }
  const endAt = (edge: EdgeDraft, id: string): number => {
    const box = boxes.get(id)!;
    const lines = linesOf(id);
    const index = lines.indexOf(edge);
    return box.y + (index < 0 ? box.height / 2 : box.height * (index + 1) / (lines.length + 1));
  };
  return { boxes, height, ends: new Map(edges.map(edge => [edge, [endAt(edge, edge.jiraId), endAt(edge, edge.freshId)]])) };
}

/** The diagram of the edited rule; the same input gives the same diagram. */
export function buildMappingDiagram(input: DiagramInput): MappingDiagram {
  const { kind, event } = input;
  const board = new Board(input);
  const rows = completeRows(kind, input.rule);
  const flows = kind === 'fields' ? fieldFlows(input, rows, board) : valueFlows(input, rows, board);
  const defaultRow = kind === 'statuses' && syncs(input.rule.direction, 'JIRA_TO_FRESH') ? flows.find(flow => flow.how === NEW_TICKET_DEFAULT) : undefined;
  if (defaultRow) {
    const node = board.node(defaultRow.to!);
    node.detail += ' · default for new tickets';
  }

  const selectedId = board.nodes.some(node => node.id === input.selectedId) ? input.selectedId : '';
  const drafts = edgesOf(input, rows, flows, selectedId);
  const { boxes, height, ends } = layOut(board, drafts);
  const left = SIZE.padding + SIZE.nodeWidth;
  const right = left + SIZE.columnGap;
  const edges = drafts.map((edge): DiagramEdge => {
    const [y1, y2] = ends.get(edge)!;
    const touches = selectedId !== '' && (edge.jiraId === selectedId || edge.freshId === selectedId);
    const arrows = [
      ...(edge.toFresh === 'none' ? [] : [{ d: arrowhead(right, y2, true), used: edge.toFresh === 'used' }]),
      ...(edge.toJira === 'none' ? [] : [{ d: arrowhead(left, y1, false), used: edge.toJira === 'used' }])
    ];
    return {
      ...edge, arrows, selected: touches && arrows.some(arrow => arrow.used), dimmed: selectedId !== '' && !touches,
      // Straight for the length of an arrowhead at both ends.
      d: `M ${num(left)} ${num(y1)} H ${num(left + 8)} ${curve(left + 8, y1, right - 8, y2)} H ${num(right)}`
    };
  });

  // A row that is not used is a line too, and the details name it.
  const lit = new Set([selectedId, ...edges.filter(edge => !edge.dimmed).flatMap(edge => [edge.jiraId, edge.freshId])]);
  const tabStop = [input.focusId, selectedId].find(id => id && boxes.has(id)) ?? board.nodes[0]?.id;
  const nodes = board.nodes.map((node): DiagramNode => {
    const detail = [node.detail, node.mapped ? '' : 'no row'].filter(Boolean).join(' · ');
    return {
      ...node, ...boxes.get(node.id)!, detail, selected: node.id === selectedId, dimmed: selectedId !== '' && !lit.has(node.id), tabStop: node.id === tabStop,
      ariaLabel: `${node.side === 'jira' ? 'Jira' : input.freshName} ${NOUNS[kind][0]} ${node.label}${detail ? `, ${detail}` : ''}`
    };
  });

  const details = selectedId ? detailsOf(input, rows, board, flows, selectedId) : { title: '', sections: [], merge: '' };
  const total = (kind === 'statuses' ? input.rule.statusMappings : kind === 'priorities' ? input.rule.priorityMappings : input.rule.fieldMappings)?.length ?? 0;
  const missing = Array.from({ length: total }, (_unused, index) => index).filter(index => !rows.some(row => row.index === index)).map(index => String(index + 1));
  const now = details.sections[0]?.groups.find(group => group.label !== EVENT_LABELS[event === 'create' ? 'update' : 'create']);
  return {
    width: right + SIZE.nodeWidth + SIZE.padding, height, nodes, edges, details,
    status: !details.title ? '' : `${details.title}. ${now
      ? `${now.label}: ${now.items.map(item => [item.value, item.how, item.row?.label.toLowerCase()].filter(Boolean).join(', ')).join('; ')}.` : details.sections[0].note}`,
    incomplete: missing.length ? `${missing.length === 1 ? 'Row' : 'Rows'} ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not filled in yet and left out.` : ''
  };
}

/**
 * The node an arrow key moves the focus to from node `id`; null when there is none. Up and Down walk the column, Left and
 * Right cross to the node the value becomes, else to one it shares a line with, else to the nearest one of the other column.
 */
export function mappingDiagramNeighbour(diagram: MappingDiagram, id: string, key: string): string | null {
  const node = diagram.nodes.find(n => n.id === id);
  if (!node) return null;
  const column = (side: DiagramSide) => diagram.nodes.filter(n => n.side === side);
  if (key === 'ArrowUp' || key === 'ArrowDown') {
    const own = column(node.side);
    return own[own.indexOf(node) + (key === 'ArrowUp' ? -1 : 1)]?.id ?? null;
  }
  const jira = node.side === 'jira';
  if (key !== (jira ? 'ArrowRight' : 'ArrowLeft')) return null;
  const lines = diagram.edges.filter(edge => (jira ? edge.jiraId : edge.freshId) === id);
  const line = lines.find(edge => (jira ? edge.toFresh : edge.toJira) === 'used') ?? lines[0];
  if (line) return jira ? line.freshId : line.jiraId;
  return column(jira ? 'fresh' : 'jira').reduce<DiagramNode | null>((best, n) => best && Math.abs(best.y - node.y) <= Math.abs(n.y - node.y) ? best : n, null)?.id ?? null;
}

/**
 * Draws the lines into `svg`, replacing what it held (Alpine templates do not render inside `<svg>`); classes only, since the
 * Content Security Policy blocks style attributes. Selected lines come last, on top, and in each line the used arrowheads.
 */
export function drawMappingDiagram(svg: SVGSVGElement, edges: DiagramEdge[]): void {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const C = TOPOLOGY_EDGE_CLASSES;
  const path = (parent: Element, className: string, d: string) => {
    const element = document.createElementNS(SVG_NS, 'path');
    element.setAttribute('class', className);
    element.setAttribute('d', d);
    parent.appendChild(element);
  };
  svg.replaceChildren(...[...edges].sort((a, b) => Number(a.selected) - Number(b.selected)).map(edge => {
    const group = document.createElementNS(SVG_NS, 'g');
    group.setAttribute('class', [C.group, edge.selected && C.selected, edge.dimmed && C.dimmed, edge.implied && 'is-implied'].filter(Boolean).join(' '));
    path(group, C.line, edge.d);
    for (const arrow of edge.arrows) path(group, arrow.used ? C.arrow : `${C.arrow} is-unused`, arrow.d);
    return group;
  }));
}
