import type { App } from '../../app.js';
import { plural } from '../confirm.js';
import { defaultFreshFields, defaultJiraFields } from './catalogues.js';
import type { FieldOption, FieldRow } from './types.js';

/** The most rows or codes the API accepts in each Status matrix list (src/routes/api.ts); the add buttons stop there. */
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
      const list: FieldOption[] = this.freshFields && this.freshFields.length > 0 ? this.freshFields : defaultFreshFields;
      if (!q) return list;
      return list.filter(f => (f.name && f.name.toLowerCase().includes(q)) || (f.id && f.id.toLowerCase().includes(q)));
    },

    filterFieldOptions(side: string, search: string): FieldOption[] {
      const q = (search || '').toLowerCase().trim();
      const isJira = side === 'jira';
      const real: FieldOption[] = isJira ? this.jiraFields : this.freshFields;
      let list: FieldOption[];
      if (real && real.length > 0) list = real;
      else list = (isJira ? defaultJiraFields : defaultFreshFields).filter(f => !f.id.startsWith(isJira ? 'customfield_' : 'cf_'));
      if (!isJira) {
        // Form-field names that differ from the ticket JSON keys the trigger filters are evaluated against
        const alias: Record<string, string> = { requester: 'requester_id', ticket_type: 'type', group: 'group_id', responder: 'responder_id', agent: 'responder_id', department: 'department_id', company: 'company_id', product: 'product_id' };
        const seen = new Set();
        // Tags are on every ticket but are not a form field, so ticket_form_fields never lists them
        list = [...list, { id: 'tags', name: 'Tags' }].map(f => ({ ...f, id: alias[f.id] || f.id })).filter(f => !seen.has(f.id) && seen.add(f.id));
      }
      if (!q) return list;
      return list.filter(f => (f.name && f.name.toLowerCase().includes(q)) || f.id.toLowerCase().includes(q));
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
      if (row.syncOnCreate === undefined) row.syncOnCreate = true;
      if (row.syncOnUpdate === undefined) row.syncOnUpdate = true;
      if (!row.valueMapping) row.valueMapping = [];
      this.selectedFieldMapping = JSON.parse(JSON.stringify(row));
      this.fieldSettingsModalOpen = true;
    },

    saveFieldSettings(): void {
      if (this.selectedFieldIndex >= 0 && this.selectedFieldMapping) {
        this.wizardForm.fieldMappings[this.selectedFieldIndex] = JSON.parse(JSON.stringify(this.selectedFieldMapping));
      }
      this.fieldSettingsModalOpen = false;
      this.selectedFieldMapping = null;
      this.selectedFieldIndex = -1;
    },

    addValueMappingRow(): void {
      if (this.selectedFieldMapping) {
        if (!this.selectedFieldMapping.valueMapping) this.selectedFieldMapping.valueMapping = [];
        this.selectedFieldMapping.valueMapping.push({ from: '', to: '' });
      }
    },

    removeValueMappingRow(idx: number): void {
      if (this.selectedFieldMapping && this.selectedFieldMapping.valueMapping) {
        this.selectedFieldMapping.valueMapping.splice(idx, 1);
      }
    },
  } satisfies ThisType<App>;
}
