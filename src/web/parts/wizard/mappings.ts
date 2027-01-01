import type { App } from '../../app.js';
import { plural } from '../confirm.js';
import { conditionRefusal } from '../../../services/sync/fieldMapping.js';
import { describeTriggerFilters } from '../../../services/sync/triggerFilterText.js';
import type { FieldMapping, TriggerFilterNode } from '../../../types/index.js';
import { freshIdField, freshIdOf, hasLabelledId, optionKey, sentToFresh, type FreshIdField } from '../../wizardWarnings.js';
import { defaultFreshFields, defaultJiraFields, freshTicketKey, FRESHSERVICE_ONLY_FIELD_IDS } from './catalogues.js';
import { cleanCondition, CONDITION_SIDES, filterNodesProblem } from './filters.js';
import type { FieldOption, FieldRow, FilterSide } from './types.js';

type ConditionDirection = typeof CONDITION_SIDES[number]['direction'];

/** One direction of the condition section of the field settings. */
export interface FieldConditionBlock {
  side: FilterSide;
  fieldSide: 'jira' | 'fresh';
  title: string;
  /** The row writes the title or description this way, which takes no condition. */
  refused: boolean;
  /** The form holds a condition for this side. */
  held: boolean;
}

/** The one option with the name of `value` and an id (`Name (ID: 12)`); undefined when none or several have that name. */
function namedIdOption(options: string[], value: unknown): string | undefined {
  const named = options.filter(option => freshIdOf(option) && optionKey(option) === optionKey(value));
  return named.length === 1 ? named[0] : undefined;
}

/**
 * Adds the id to every option row of a `freshIdField` mapping that holds only the name of one loaded entry. Where the row
 * would take the value of a later row that maps another entry, the cell holds the bare id: with `Name (ID: 3)` on one
 * side, applyValueMapping also matches a Jira value against that name and id, and a Freshworks id against the row's
 * Jira value (Jira options `1`, `2`, `3` beside urgency codes 1-3).
 */
export function completeFreshIds(row: FieldRow, options: string[]): void {
  if (!freshIdField(row.freshField)) return;
  for (const vm of row.valueMapping || []) {
    // Only '' clears an `_id` field (normalizeFreshPayload); spaces fail the write.
    if (String(vm.to ?? '').trim() === '') vm.to = '';
    // A row with `Name (ID: 12)` on its Jira side is complete for applyValueMapping; a bare number there is a Jira value.
    if (!freshIdOf(vm.to) && !hasLabelledId(vm.from)) vm.to = namedIdOption(options, vm.to) ?? vm.to;
  }
  (row.valueMapping || []).forEach((vm, index, rows) => {
    const id = freshIdOf(vm.to);
    if (!id || !hasLabelledId(vm.to) || hasLabelledId(vm.from)) return;
    const takesLaterValue = rows.slice(index + 1).some(later => {
      const laterId = freshIdOf(sentToFresh(later));
      return laterId !== id && optionKey(later.from) !== optionKey(vm.from)
        && ([optionKey(vm.to), id].includes(optionKey(later.from)) || (laterId !== '' && [optionKey(vm.from), optionKey(vm.to)].includes(laterId)));
    });
    if (takesLaterValue) vm.to = id;
  });
}

/** The most rows or codes the API accepts in each Status matrix list (src/routes/api/bodySchemas.ts); the add buttons stop there. */
export const MAX_TRANSITION_FIELD_ROWS = 20;
export const MAX_TRANSITION_PATH_ROWS = 20;
export const MAX_CLOSED_STATUSES = 50;

/**
 * Mapping rows of the rule editor: statuses, priorities, fields with their value mappings and settings, resolve fields,
 * Jira transition fields and paths, and the custom Freshworks statuses counted as closed.
 */
export function wizardMappingsPart() {
  return {
    fieldSettingsModalOpen: false,
    selectedFieldMapping: null as FieldRow | null,
    selectedFieldIndex: -1,
    /** Why the last "Save Settings" kept the field settings open; '' for nothing. */
    fieldConditionError: '',

    addStatusMappingRow(): void {
      this.wizardForm.statusMappings.push({ jiraStatus: '', freshStatus: '2', isCreationDefault: false, isCustom: false });
    },
    removeStatusMappingRow(idx: number): void {
      this.wizardForm.statusMappings.splice(idx, 1);
    },
    addFreshResolveFieldRow(): void {
      this.wizardForm.freshResolveFields.push({ field: '', value: '' });
    },
    removeFreshResolveFieldRow(idx: number): void {
      this.wizardForm.freshResolveFields.splice(idx, 1);
    },
    addJiraTransitionFieldRow(): void {
      if (this.wizardForm.jiraTransitionFields.length >= MAX_TRANSITION_FIELD_ROWS) return;
      this.wizardForm.jiraTransitionFields.push({ jiraStatus: '', field: '', value: '' });
    },
    removeJiraTransitionFieldRow(idx: number): void {
      this.wizardForm.jiraTransitionFields.splice(idx, 1);
    },
    addJiraTransitionPathRow(): void {
      if (this.wizardForm.jiraTransitionPaths.length >= MAX_TRANSITION_PATH_ROWS) return;
      this.wizardForm.jiraTransitionPaths.push({ jiraStatus: '', via: ['', ''] });
    },
    removeJiraTransitionPathRow(idx: number): void {
      this.wizardForm.jiraTransitionPaths.splice(idx, 1);
    },
    /** Adds the typed code (6 or more, the custom statuses) to the statuses counted as closed; a code already there is kept once. */
    addFreshClosedStatus(): void {
      const code = Number(this.freshClosedStatusInput);
      const codes = this.wizardForm.freshClosedStatuses;
      if (this.freshClosedStatusInput === '' || !Number.isInteger(code) || code < 6 || code > 2147483647) {
        this.notify('Enter a custom status code: a whole number of 6 or more (2-5 are the default statuses).', 'error');
        return;
      }
      if (!codes.some(c => Number(c) === code)) {
        if (codes.length >= MAX_CLOSED_STATUSES) return;
        codes.push(code);
      }
      this.freshClosedStatusInput = '';
    },
    setCreationDefault(selectedIdx: number): void {
      this.wizardForm.statusMappings.forEach((row, idx) => {
        row.isCreationDefault = (idx === selectedIdx);
      });
    },

    addPriorityMappingRow(): void {
      this.wizardForm.priorityMappings.push({ jiraPriority: '', freshPriority: 2, isCustom: false });
    },
    removePriorityMappingRow(idx: number): void {
      this.wizardForm.priorityMappings.splice(idx, 1);
    },

    addFieldMappingRow(): void {
      this.wizardForm.fieldMappings.push({ 
        jiraField: '', 
        freshField: '', 
        direction: 'BIDIRECTIONAL',
        syncOnCreate: true,
        syncOnUpdate: true
      });
    },
    removeFieldMappingRow(idx: number): void {
      this.wizardForm.fieldMappings.splice(idx, 1);
    },
    /**
     * Moves a row one place up (-1) or down (1): of the rows into one field, the first whose condition is met writes it.
     * With the click event, the focus follows the row, so it can be moved again from the keyboard.
     */
    moveFieldMappingRow(idx: number, offset: number, event?: unknown): void {
      const rows = this.wizardForm.fieldMappings;
      const to = idx + offset;
      if (to < 0 || to >= rows.length) return;
      rows.splice(to, 0, ...rows.splice(idx, 1));
      if (this.selectedFieldIndex === idx) this.selectedFieldIndex = to;
      else if (this.selectedFieldIndex === to) this.selectedFieldIndex = idx;
      if (event) void this.$nextTick(() => {
        const row = document.getElementById('wizard-field-row-' + to);
        (row?.querySelector<HTMLElement>(`[data-move="${offset}"]:not(:disabled)`) ?? row?.querySelector<HTMLElement>('[data-move]:not(:disabled)'))?.focus();
      });
    },

    /** Whether the rule syncs a direction at all. */
    ruleSyncs(direction: ConditionDirection): boolean {
      return this.wizardForm.direction !== (direction === 'JIRA_TO_FRESH' ? 'FRESH_TO_JIRA' : 'JIRA_TO_FRESH');
    },

    /** A direction as the texts about conditions name it: `Jira → Freshservice`. */
    conditionDirectionLabel(direction: ConditionDirection): string {
      return direction === 'JIRA_TO_FRESH' ? `Jira → ${this.wizardFreshName}` : `${this.wizardFreshName} → Jira`;
    },

    /**
     * The condition of a row as text, per direction, for its badge; '' for none. A side the row or the rule does not sync is
     * left out, except one the row cannot take, which the save refuses.
     */
    fieldConditionText(row: FieldRow): string {
      return CONDITION_SIDES.flatMap(({ direction, side }) => {
        const nodes = row.condition?.[side];
        const refusal = conditionRefusal(row as unknown as FieldMapping, direction);
        if (!nodes?.length || refusal === 'DIRECTION' || (!refusal && !this.ruleSyncs(direction))) return [];
        return [`${this.conditionDirectionLabel(direction)}: only when ${describeTriggerFilters(nodes as TriggerFilterNode[])}`];
      }).join('; ');
    },

    /**
     * The directions of the condition section of the open field settings: those the row and the rule sync, and any of the row
     * that holds a condition, whatever the rule syncs. The save sends that one too, so it can be seen, completed and removed.
     */
    get fieldConditionBlocks(): FieldConditionBlock[] {
      const row = this.selectedFieldMapping;
      if (!row) return [];
      return CONDITION_SIDES.flatMap(({ direction, side, fieldSide }) => {
        const refusal = conditionRefusal(row as unknown as FieldMapping, direction);
        const refused = refusal !== null;
        const held = !!row.condition?.[side]?.length;
        if (refusal === 'DIRECTION' || (!this.ruleSyncs(direction) && !held)) return [];
        const way = this.conditionDirectionLabel(direction);
        const title = refused ? `${way}: this row writes the title or description, which takes no condition.`
          : `${way}: only when the ${fieldSide === 'jira' ? 'Jira issue' : 'ticket'} matches${this.ruleSyncs(direction) ? '' : ' (not used now: the rule does not sync this way)'}`;
        return [{ side, fieldSide, title, refused, held }];
      });
    },

    removeFieldCondition(side: FilterSide): void {
      delete this.selectedFieldMapping?.condition?.[side];
    },
    async clearFieldMappings(): Promise<void> {
      if (!await this.askConfirm({
        title: 'Clear field mappings',
        message: 'Are you sure you want to clear all field mappings?',
        details: [
          'Removed: ' + plural(this.wizardForm.fieldMappings.length, 'field mapping') + ' with their value mappings and settings',
          'Nothing is saved until you save the rule'
        ],
        confirmLabel: 'Clear mappings',
        tone: 'danger'
      })) return;
      this.wizardForm.fieldMappings = [];
    },

    filteredJiraFields(search: string): FieldOption[] {
      const q = (search || '').toLowerCase().trim();
      const list: FieldOption[] = this.jiraFields && this.jiraFields.length > 0 ? this.jiraFields : defaultJiraFields;
      if (!q) return list;
      return list.filter(f => (f.name && f.name.toLowerCase().includes(q)) || (f.id && f.id.toLowerCase().includes(q)));
    },

    filteredFreshFields(search: string): FieldOption[] {
      const q = (search || '').toLowerCase().trim();
      const list: FieldOption[] = this.freshFields && this.freshFields.length > 0 ? this.freshFields
        : defaultFreshFields.filter(f => this.wizardFreshPlatform !== 'freshdesk' || !FRESHSERVICE_ONLY_FIELD_IDS.includes(f.id));
      if (!q) return list;
      return list.filter(f => (f.name && f.name.toLowerCase().includes(q)) || (f.id && f.id.toLowerCase().includes(q)));
    },

    /** True when the typed search names none of `options` exactly (by id or name): the field picker offers it as a custom key. */
    offersCustomField(options: FieldOption[], search: string): boolean {
      return !!search && !options.some(f => f.id.toLowerCase() === search.toLowerCase() || f.name.toLowerCase() === search.toLowerCase());
    },

    /** The loaded Jira custom fields (`customfield_*`), offered by the custom field inputs of the Features stage. */
    get jiraCustomFieldOptions(): FieldOption[] {
      return this.jiraFields.filter(f => f.id.startsWith('customfield_'));
    },

    /** The loaded Freshworks custom fields (marked custom by the server, or named `cf_*`), offered by the custom field inputs of the Features stage. */
    get freshCustomFieldOptions(): FieldOption[] {
      return this.freshFields.filter(f => f.custom === true || f.id.startsWith('cf_'));
    },

    filterFieldOptions(side: string, search: string): FieldOption[] {
      const q = (search || '').toLowerCase().trim();
      const isJira = side === 'jira';
      const real: FieldOption[] = isJira ? this.jiraFields : this.freshFields;
      let list: FieldOption[];
      if (real && real.length > 0) list = real;
      else list = (isJira ? defaultJiraFields : defaultFreshFields).filter(f => !f.id.startsWith(isJira ? 'customfield_' : 'cf_')
        && (isJira || this.wizardFreshPlatform !== 'freshdesk' || !FRESHSERVICE_ONLY_FIELD_IDS.includes(f.id)));
      if (!isJira) {
        // Form-field names that differ from the ticket JSON keys the trigger filters are evaluated against
        const seen = new Set();
        // Tags are on every ticket but are not a form field, so ticket_form_fields never lists them
        list = [...list, { id: 'tags', name: 'Tags' }].map(f => ({ ...f, id: freshTicketKey(f.id, f.custom === true) })).filter(f => !seen.has(f.id) && seen.add(f.id));
      }
      if (!q) return list;
      return list.filter(f => (f.name && f.name.toLowerCase().includes(q)) || f.id.toLowerCase().includes(q));
    },

    /** True when the trimmed search is no filter field id of the side exactly: the condition's field picker offers it as a custom key. */
    offersCustomFilterField(side: string, search: string): boolean {
      const key = search.trim();
      return !!key && !this.filterFieldOptions(side, search).some(f => f.id.toLowerCase() === key.toLowerCase());
    },

    filterFieldLabel(side: string, id: string): string {
      const found = this.filterFieldOptions(side, '').find(f => f.id === id);
      return found ? found.name + ' (' + id + ')' : id;
    },

    /** True only when the real field list is loaded and the filter field matches none of its ids. */
    filterFieldUnknown(side: string, field: string): boolean {
      const real: FieldOption[] = side === 'jira' ? this.jiraFields : this.freshFields;
      if (!real || real.length === 0 || !field) return false;
      const key = String(field).replace(/^(fields|custom_fields)\./i, '').toLowerCase();
      return !this.filterFieldOptions(side, '').some(f => f.id.toLowerCase() === key);
    },

    getJiraFieldLabel(fieldId: string): string {
      if (!fieldId) return 'Select Jira Field';
      const list: FieldOption[] = this.jiraFields && this.jiraFields.length > 0 ? this.jiraFields : defaultJiraFields;
      const found = list.find(f => f.id === fieldId || f.name === fieldId);
      return found ? found.name : fieldId;
    },

    getFreshFieldLabel(fieldId: string): string {
      if (!fieldId) return 'Select Freshworks Field';
      const list: FieldOption[] = this.freshFields && this.freshFields.length > 0 ? this.freshFields : defaultFreshFields;
      const found = list.find(f => f.id === fieldId || f.name === fieldId);
      return found ? found.name : fieldId;
    },

    openFieldSettings(row: FieldRow, idx: number): void {
      this.selectedFieldIndex = idx;
      this.fieldConditionError = '';
      if (row.syncOnCreate === undefined) row.syncOnCreate = true;
      if (row.syncOnUpdate === undefined) row.syncOnUpdate = true;
      if (!row.valueMapping) row.valueMapping = [];
      this.selectedFieldMapping = JSON.parse(JSON.stringify(row)) as FieldRow;
      completeFreshIds(this.selectedFieldMapping, this.valueMappingOptions('fresh'));
      this.fieldSettingsModalOpen = true;
    },

    saveFieldSettings(): void {
      if (this.selectedFieldIndex >= 0 && this.selectedFieldMapping) {
        // An incomplete condition keeps the dialog open.
        this.fieldConditionError = '';
        for (const block of this.fieldConditionBlocks) {
          const problem = block.refused ? null : filterNodesProblem(this.selectedFieldMapping.condition?.[block.side] || []);
          if (!problem) continue;
          const way = this.conditionDirectionLabel(block.side === 'jiraFilters' ? 'JIRA_TO_FRESH' : 'FRESH_TO_JIRA');
          this.fieldConditionError = `The condition for ${way} ${problem}. Fill it in or remove it.`;
          return;
        }
        const condition = cleanCondition(this.selectedFieldMapping.condition);
        if (condition) this.selectedFieldMapping.condition = condition;
        else delete this.selectedFieldMapping.condition;
        completeFreshIds(this.selectedFieldMapping, this.valueMappingOptions('fresh'));
        // An emptied input is '' (or spaces), which is no number and fails the write of a code (normalizeFreshPayload): saved as not set.
        if (this.selectedFreshIdField) for (const key of ['defaultValueOnCreate', 'emptyFallback']) {
          const value = this.selectedFieldMapping[key];
          if (typeof value === 'string' && value.trim() === '') delete this.selectedFieldMapping[key];
        }
        this.wizardForm.fieldMappings[this.selectedFieldIndex] = JSON.parse(JSON.stringify(this.selectedFieldMapping));
      }
      this.fieldSettingsModalOpen = false;
      this.selectedFieldMapping = null;
      this.selectedFieldIndex = -1;
    },

    /** Adds an option row; for a `freshIdField`, a row given one side gets the entry of the same name on the other. */
    addValueMappingRow(from = '', to = ''): void {
      if (this.selectedFieldMapping) {
        if (this.selectedFreshIdField) {
          if (from && !to) to = namedIdOption(this.valueMappingOptions('fresh'), from) ?? '';
          else if (to && !from) from = this.valueMappingOptions('jira').find(option => optionKey(option) === optionKey(to)) ?? '';
        }
        if (!this.selectedFieldMapping.valueMapping) this.selectedFieldMapping.valueMapping = [];
        this.selectedFieldMapping.valueMapping.push({ from, to });
      }
    },

    /**
     * The option values of one side of the field mapping open in the field settings (JFSHD-117): the Jira field's
     * allowed values on the rule's create screen (GET /api/jira/createmeta, so only fields on that screen), or the
     * Freshworks field's choices; for a `freshIdField` as `Name (ID: 12)`, groups, departments and companies from their own lists. Empty when not loaded or the field has none; any value can still be typed.
     */
    valueMappingOptions(side: 'jira' | 'fresh'): string[] {
      const row = this.selectedFieldMapping;
      if (!row) return [];
      if (side === 'jira') {
        const id = String(row.jiraField || '').replace(/^fields\./, '');
        return (this.wizardCreateMeta || []).find(f => f.fieldId === id)?.options || [];
      }
      const idField = freshIdField(row.freshField);
      const entries = idField === 'group_id' ? this.freshGroups : idField === 'department_id' ? this.freshDepartments
        : idField === 'company_id' ? this.freshCompanies : [];
      if (entries.length) return entries.map(entry => `${entry.name.trim()} (ID: ${entry.id})`);
      const id = idField ?? String(row.freshField || '').replace(/^custom_fields\./, '');
      return this.freshFields.find(f => f.id === id)?.options || [];
    },

    /**
     * Options of one side that no row maps and that the other side has no option of the same name for (case
     * ignored, as `applyValueMapping` does), only while both sides have options and the mapping writes from that side.
     * A `freshIdField` always needs a row: Freshworks takes and returns its id, never the name.
     */
    unmappedValueOptions(side: 'jira' | 'fresh'): string[] {
      const row = this.selectedFieldMapping;
      if (!row) return [];
      if (row.direction === (side === 'jira' ? 'FRESH_TO_JIRA' : 'JIRA_TO_FRESH')) return [];
      const own = this.valueMappingOptions(side);
      const other = this.valueMappingOptions(side === 'jira' ? 'fresh' : 'jira');
      if (!own.length || !other.length) return [];
      const rows = (row.valueMapping || []).map(vm => side === 'jira' ? vm.from : vm.to);
      if (this.selectedFreshIdField && side === 'fresh' && own.some(freshIdOf)) {
        // Two groups can share a name, so a row covers the one whose id it holds. The form field's choices, offered when the
        // groups cannot be listed, have no ids and are compared by name below.
        const ids = new Set((row.valueMapping || []).map(vm => freshIdOf(sentToFresh(vm))));
        return own.filter(option => !ids.has(freshIdOf(option)));
      }
      // The name in `Name (ID: 12)` maps a Jira value of that name too (applyValueMapping); a name without an id does not.
      const named = this.selectedFreshIdField ? (row.valueMapping || []).map(vm => vm.to).filter(hasLabelledId) : other;
      const covered = new Set([...named, ...rows].map(optionKey));
      return own.filter(option => !covered.has(optionKey(option)));
    },

    /** The `freshIdField` of the mapping open in the field settings, else null. */
    get selectedFreshIdField(): FreshIdField | null {
      return freshIdField(this.selectedFieldMapping?.freshField);
    },

    /**
     * True for a typed value that is not one of the loaded options of its side (case ignored; a `freshIdField` by
     * its id, so a name alone is unknown, unless the row holds the id on its Jira side `from`); false while none are loaded.
     */
    isUnknownValueOption(side: 'jira' | 'fresh', value: unknown, from?: unknown): boolean {
      const options = this.valueMappingOptions(side);
      if (side === 'fresh' && this.selectedFreshIdField && options.some(freshIdOf)) {
        return optionKey(value) !== '' && !options.some(option => freshIdOf(option) === freshIdOf(sentToFresh({ from, to: value })));
      }
      return options.length > 0 && optionKey(value) !== '' && !options.some(option => optionKey(option) === optionKey(value));
    },

    removeValueMappingRow(idx: number): void {
      if (this.selectedFieldMapping && this.selectedFieldMapping.valueMapping) {
        this.selectedFieldMapping.valueMapping.splice(idx, 1);
      }
    },
  } satisfies ThisType<App>;
}
