import type { App } from '../../app.js';
import type { TriggerFiltersConfig, TriggerFiltersListOrScope } from '../../dto.js';
import { isFilterGroup } from '../../../services/sync/triggerFilterText.js';
import type { EditorFilterScope, EditorTriggerFilters, FieldRowCondition, FilterCondition, FilterGroup, FilterListName, FilterNode, FilterRow, FilterScopeName, FilterSide } from './types.js';

/** The two directions of a field mapping condition, with the list that holds each and the side its fields are of. */
export const CONDITION_SIDES = [
  { direction: 'JIRA_TO_FRESH', side: 'jiraFilters', fieldSide: 'jira' },
  { direction: 'FRESH_TO_JIRA', side: 'freshFilters', fieldSide: 'fresh' }
] as const;

/** `isFilterGroup` of the engine, typed for the editor's nodes. */
const isGroup = (node: FilterNode): node is FilterGroup => isFilterGroup(node);

/** What makes the first incomplete node of a list incomplete (`has an empty group`), or null when every node is complete. */
export function filterNodesProblem(nodes: FilterNode[]): string | null {
  for (const node of nodes) {
    if (isGroup(node)) {
      if (node.conditions.length === 0) return 'has an empty group';
      const inner = filterNodesProblem(node.conditions);
      if (inner) return inner;
    } else if (!String(node.field || '').trim()) {
      return 'has a condition without a field';
    }
  }
  return null;
}

/** Filter nodes as the save sends them: trimmed fields and values, an empty value for IS_EMPTY/IS_NOT_EMPTY. */
export function cleanFilterNodes(nodes: FilterNode[] | undefined): FilterNode[] {
  return (nodes || []).map((node): FilterNode => {
    if (isGroup(node)) return { match: node.match, conditions: cleanFilterNodes(node.conditions) };
    const noValue = node.operator === 'IS_EMPTY' || node.operator === 'IS_NOT_EMPTY';
    return { field: String(node.field || '').trim(), operator: node.operator, value: noValue ? '' : String(node.value ?? '').trim() };
  });
}

/** A field mapping condition as the save sends it: the nodes cleaned and empty sides left out; undefined when none is left. */
export function cleanCondition(condition: FieldRowCondition | undefined): FieldRowCondition | undefined {
  const sides = CONDITION_SIDES.flatMap(({ side }) => condition?.[side]?.length ? [[side, cleanFilterNodes(condition[side])] as const] : []);
  return sides.length ? Object.fromEntries(sides) : undefined;
}

/** One filter scope card of the editor. */
export interface FilterScopeCard {
  side: FilterSide;
  scope: FilterScopeName;
  title: string;
  description: string;
  fieldPlaceholder: string;
  valuePlaceholder: string;
  preset?: { label: string; field: string; operator: string; value: string };
}

/** Trigger filters of the rule editor: a tree of conditions and ANY/ALL groups per side and scope. */
export function wizardFiltersPart() {
  return {
    filterSides: [
      { side: 'jiraFilters', fieldSide: 'jira' },
      { side: 'freshFilters', fieldSide: 'fresh' }
    ],
    filterScopes: [
      { side: 'jiraFilters', scope: 'all', title: 'ALL items filters', description: 'Applies to all issues (initial creation and ongoing updates).',
        fieldPlaceholder: 'Field (e.g. labels)', valuePlaceholder: 'Value (e.g. freshservice-integration)',
        preset: { label: '+ preset label', field: 'labels', operator: 'CONTAINS', value: 'freshservice-integration' } },
      { side: 'jiraFilters', scope: 'newItems', title: 'NEW items filters', description: 'Applies ONLY when creating a new ticket (initial sync).',
        fieldPlaceholder: 'Field', valuePlaceholder: 'Value' },
      { side: 'jiraFilters', scope: 'synced', title: 'SYNCED items filters', description: 'Applies to ongoing updates on already-linked issues.',
        fieldPlaceholder: 'Field', valuePlaceholder: 'Value' },
      { side: 'freshFilters', scope: 'all', title: 'ALL items filters', description: 'Applies to all tickets (creation and ongoing updates).',
        fieldPlaceholder: 'Field', valuePlaceholder: 'Value' },
      { side: 'freshFilters', scope: 'newItems', title: 'NEW items filters', description: 'Applies ONLY when creating a new issue from {fresh}.',
        fieldPlaceholder: 'Field (e.g. status)', valuePlaceholder: 'Value (e.g. Pending Third-Party)',
        preset: { label: '+ preset status', field: 'status', operator: 'CONTAINS', value: 'Pending Third-Party' } },
      { side: 'freshFilters', scope: 'synced', title: 'SYNCED items filters', description: 'Applies to ongoing updates on already-linked tickets.',
        fieldPlaceholder: 'Field (e.g. thirdparty_vendor)', valuePlaceholder: 'Value' }
    ] as FilterScopeCard[],

    /** The scope cards of one side (`jiraFilters` or `freshFilters`), in the order the editor shows them. */
    filterScopesOf(side: string): FilterScopeCard[] {
      return this.filterScopes.filter(s => s.side === side);
    },

    /** Deep-copies filter nodes (conditions and nested groups) so the form never shares references with its source. */
    copyFilterNodes(nodes: unknown): FilterNode[] {
      return (Array.isArray(nodes) ? nodes : []).map((node: FilterNode): FilterNode => this.isFilterGroup(node)
        ? { match: node.match === 'ANY' ? 'ANY' : 'ALL', conditions: this.copyFilterNodes(node.conditions) }
        : { ...node });
    },

    normalizeTriggerFilters(tf: TriggerFiltersConfig | EditorTriggerFilters | null | undefined): EditorTriggerFilters {
      const normScope = (scope: TriggerFiltersListOrScope | EditorFilterScope | undefined): EditorFilterScope => {
        if (!scope) return { all: [], newItems: [], synced: [] };
        if (Array.isArray(scope)) return { all: this.copyFilterNodes(scope), newItems: [], synced: [] };
        return {
          all: this.copyFilterNodes(scope.all),
          newItems: this.copyFilterNodes(scope.newItems),
          synced: this.copyFilterNodes(scope.synced)
        };
      };
      return {
        jiraFilters: normScope(tf?.jiraFilters),
        freshFilters: normScope(tf?.freshFilters)
      };
    },

    isFilterGroup(node: FilterNode | null | undefined): node is FilterGroup {
      return !!node && Array.isArray((node as FilterGroup).conditions);
    },

    newFilterCondition(): FilterCondition {
      return { field: '', operator: 'CONTAINS', value: '' };
    },

    newFilterGroup(): FilterGroup {
      return { match: 'ANY', conditions: [this.newFilterCondition()] };
    },

    /** The (created on demand) top-level node list of one side/scope; `condition` is that of the open field mapping. */
    filterScopeList(side: FilterSide, scope: FilterListName): FilterNode[] {
      if (scope === 'condition') {
        const row = this.selectedFieldMapping;
        if (!row) return [];
        // Read back through the row, so Alpine's reactive objects are the ones edited.
        if (!row.condition) row.condition = {};
        if (!row.condition[side]) row.condition[side] = [];
        return row.condition[side];
      }
      if (!this.wizardForm.triggerFilters) {
        this.wizardForm.triggerFilters = {
          jiraFilters: { all: [], newItems: [], synced: [] },
          freshFilters: { all: [], newItems: [], synced: [] }
        };
      }
      if (!this.wizardForm.triggerFilters[side]) {
        this.wizardForm.triggerFilters[side] = { all: [], newItems: [], synced: [] };
      }
      if (!Array.isArray(this.wizardForm.triggerFilters[side][scope])) {
        this.wizardForm.triggerFilters[side][scope] = [];
      }
      return this.wizardForm.triggerFilters[side][scope];
    },

    /** The node list found by walking `path` (indices of nested groups) from the scope list; null when the path is invalid. */
    filterListAt(side: FilterSide, scope: FilterListName, path: number[]): FilterNode[] | null {
      let list = this.filterScopeList(side, scope);
      for (const index of path) {
        const node = list[index];
        if (!this.isFilterGroup(node)) return null;
        list = node.conditions;
      }
      return list;
    },

    /**
     * Flattens the filter tree of one scope into render rows. `node` is the live (reactive) object,
     * `path` the index path from the scope list, `depth` the nesting level (0 = top level).
     */
    filterRows(side: FilterSide, scope: FilterListName): FilterRow[] {
      const rows: FilterRow[] = [];
      const walk = (nodes: FilterNode[], prefix: number[]): void => nodes.forEach((node, i) => {
        const path = [...prefix, i];
        const depth = path.length - 1;
        if (this.isFilterGroup(node)) {
          rows.push({ type: 'group', node, path, depth });
          walk(node.conditions, path);
          rows.push({ type: 'groupEnd', node, path, depth });
        } else {
          rows.push({ type: 'condition', node, path, depth });
        }
      });
      // Reading creates nothing: an opened and unchanged field mapping gets no condition.
      walk((scope === 'condition' ? this.selectedFieldMapping?.condition?.[side] : this.wizardForm.triggerFilters?.[side]?.[scope]) || [], []);
      return rows;
    },

    countFilterConditions(side: FilterSide, scope: FilterScopeName): number {
      return this.filterRows(side, scope).filter(r => r.type === 'condition').length;
    },

    /** Appends a node to the list at `parentPath` ([] = scope top level). A group may not be added below a subgroup. */
    addFilterNode(side: FilterSide, scope: FilterListName, parentPath: number[], node: FilterNode): void {
      if (this.isFilterGroup(node) && parentPath.length >= 2) return;
      const list = this.filterListAt(side, scope, parentPath);
      if (list) list.push(node);
    },

    removeFilterNode(side: FilterSide, scope: FilterListName, path: number[]): void {
      if (!path.length) return;
      const list = this.filterListAt(side, scope, path.slice(0, -1));
      if (list) list.splice(path[path.length - 1], 1);
    },

    addPresetFilter(targetSide: FilterSide, targetScope: FilterScopeName, field: string, operator: string, value: string): void {
      const list = this.filterScopeList(targetSide, targetScope);
      const exists = list.some(
        f => !this.isFilterGroup(f) && String(f.field || '').toLowerCase() === field.toLowerCase() && String(f.value || '').toLowerCase() === value.toLowerCase()
      );
      if (!exists) {
        list.push({ field, operator, value });
      }
    },

    /** Returns a message naming the first incomplete filter node, or null when every scope is valid. */
    validateTriggerFilters(): string | null {
      const sides: Record<string, string> = { jiraFilters: 'Jira', freshFilters: this.wizardFreshName };
      for (const sc of this.filterScopes) {
        const problem = filterNodesProblem(this.wizardForm.triggerFilters?.[sc.side]?.[sc.scope] || []);
        if (problem) return `Trigger filters: ${sides[sc.side]} ${sc.title} ${problem}. Fill it in or remove it.`;
      }
      return null;
    },

    /** Save payload for the trigger filters: trimmed fields and values, empty value for IS_EMPTY/IS_NOT_EMPTY. */
    triggerFiltersPayload(): EditorTriggerFilters {
      const side = (s: Partial<EditorFilterScope> | undefined): EditorFilterScope => ({ all: cleanFilterNodes(s?.all), newItems: cleanFilterNodes(s?.newItems), synced: cleanFilterNodes(s?.synced) });
      return { jiraFilters: side(this.wizardForm.triggerFilters?.jiraFilters), freshFilters: side(this.wizardForm.triggerFilters?.freshFilters) };
    },
  } satisfies ThisType<App>;
}
