import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { Parser } from 'htmlparser2';
import { dashboardHtml as html, loadSyncApp, loadWebModule, plain } from './helpers/dashboardHarness.js';

// The warning summary of the rule editor's footer (JFSHD-174): what each warning of src/web/wizardWarnings.ts says in
// the summary and where it leads, the groups by stage, and openWizardWarning, which only shows and focuses. The warning
// texts themselves are covered in dashboardWizardDraft, the popover in a real browser in browser/dashboardSmoke.

type Warning = { stage: string; check: string; message: string; subject: string; summary: string; focusId: string };
type Group = { stage: string; title: string; warnings: Warning[] };

// --- What each warning says and where it leads ------------------------------------------------------

const { collectWizardWarnings } = loadWebModule('src/web/wizardWarnings.ts');

interface Case {
  name: string;
  rule: Record<string, unknown>;
  jiraFields?: unknown[];
  createMeta?: unknown[];
  freshStatuses?: Array<{ id: number; name: string }>;
  zonelessDates?: string[];
  platform?: string;
  jiraStatuses?: string[];
  /** The warnings the case raises, in order: a part of the message, the id of the element it leads to and the check that found it. */
  expected: Array<[RegExp, string, string]>;
}

const defaultRow = { jiraStatus: 'To Do', freshStatus: '2', isCreationDefault: true };
/** A mapping before the one at fault, so that the row the warning names is not the first. */
const summaryMapping = { jiraField: 'summary', freshField: 'subject', direction: 'BIDIRECTIONAL' };
const fieldsRule = (mapping: object, extra: object = {}) => ({ direction: 'BIDIRECTIONAL', statusMappings: [defaultRow],
  fieldMappings: [summaryMapping, { jiraField: 'customfield_1', direction: 'BIDIRECTIONAL', ...mapping }], ...extra });

const team = [{ id: 'customfield_1', name: 'Team', schema: { type: 'option' } }];
const customer = [{ fieldId: 'customfield_9', name: 'Customer', required: true, hasDefaultValue: false, schema: { type: 'string' } }];
const customerRow = (row: object) => fieldsRule({ freshField: 'cf_team' },
  { fieldMappings: [summaryMapping, { jiraField: 'customfield_9', freshField: 'cf_customer', ...row }] });

/** A mapping into the numeric Freshworks field `freshField` with these option rows, at row 1. */
const numeric = (name: string, mapping: object, message: RegExp, direction = 'BIDIRECTIONAL'): Case => ({
  name, rule: fieldsRule({ freshField: 'urgency', ...mapping }, { direction }), jiraFields: team, expected: [[message, 'wizard-field-row-1', 'form']] });

const CASES: Case[] = [
  { name: 'cascading select', rule: fieldsRule({ freshField: 'cf_team' }),
    jiraFields: [{ id: 'customfield_1', name: 'Team', schema: { type: 'option-with-child' } }], expected: [[/cascading select/, 'wizard-field-row-1', 'fieldTypes']] },
  { name: 'user picker without user mappings', rule: fieldsRule({ freshField: 'cf_owner' }),
    jiraFields: [{ id: 'customfield_1', name: 'Owner', schema: { type: 'user' } }], expected: [[/user picker/, 'wizard-field-row-1', 'fieldTypes']] },
  { name: 'required create field without a row', rule: fieldsRule({ freshField: 'cf_team' }), createMeta: customer,
    expected: [[/Jira requires "Customer"/, 'wizard-field-mappings', 'requiredFields']] },
  { name: 'required create field with a Jira -> Freshworks row', rule: customerRow({ direction: 'JIRA_TO_FRESH' }), createMeta: customer,
    expected: [[/Jira requires "Customer"/, 'wizard-field-row-1', 'requiredFields']] },
  { name: 'required create field with a row off on create', rule: customerRow({ direction: 'BIDIRECTIONAL', syncOnCreate: false }), createMeta: customer,
    expected: [[/Jira requires "Customer"/, 'wizard-field-row-1', 'requiredFields']] },
  { name: 'parent of a sub-task type', rule: fieldsRule({ freshField: 'cf_team' }, { jiraIssueType: 'Sub-task' }),
    createMeta: [{ fieldId: 'parent', name: 'Parent', required: true, hasDefaultValue: false }], expected: [[/requires a parent/, 'wizard-field-mappings', 'requiredFields']] },
  { name: 'second field row into one Freshworks field', rule: fieldsRule({ freshField: 'title', direction: 'JIRA_TO_FRESH' }),
    expected: [[/Field mapping row 2 .* is not used Jira → Freshworks/, 'wizard-field-row-1', 'form']] },
  { name: 'required create field filled only when a condition is met', rule: customerRow({ direction: 'FRESH_TO_JIRA', condition: { freshFilters: [{ field: 'status', operator: 'EQUALS', value: '2' }] } }),
    createMeta: customer, expected: [[/does not meet the condition of row 2/, 'wizard-field-row-1', 'requiredFields']] },
  { name: 'conditional row that owns a matrix field', rule: fieldsRule({ freshField: 'responder_id', direction: 'JIRA_TO_FRESH', condition: { jiraFilters: [{ field: 'labels', operator: 'CONTAINS', value: 'vip' }] } }),
    expected: [[/owns the Freshworks responder/, 'wizard-field-row-1', 'form']] },
  { name: 'duplicated status row', rule: { direction: 'BIDIRECTIONAL', statusMappings: [defaultRow, { jiraStatus: 'To Do', freshStatus: '2' }] },
    expected: [[/Status row 2 .* is never used/, 'wizard-status-row-1', 'form']] },
  { name: 'duplicated priority row', rule: { direction: 'BIDIRECTIONAL', statusMappings: [defaultRow],
    priorityMappings: [{ jiraPriority: 'High', freshPriority: '3' }, { jiraPriority: 'High', freshPriority: '3' }] },
    expected: [[/Priority row 2 .* is never used/, 'wizard-priority-row-1', 'form']] },
  { name: 'no creation default', rule: { direction: 'BIDIRECTIONAL', statusMappings: [] }, expected: [[/No status row is the default/, 'wizard-status-mappings', 'form']] },
  { name: 'two creation defaults', rule: { direction: 'BIDIRECTIONAL', statusMappings: [defaultRow, { jiraStatus: 'Doing', freshStatus: '3' },
    { jiraStatus: 'Done', freshStatus: '4', isCreationDefault: true }] }, expected: [[/2 status rows are marked/, 'wizard-status-row-2', 'form']] },
  { name: 'Freshworks statuses without a row', rule: { direction: 'BIDIRECTIONAL', statusMappings: [defaultRow] },
    freshStatuses: [{ id: 2, name: 'Open' }, { id: 6, name: 'Waiting' }], expected: [[/^Freshworks statuses without a row/, 'wizard-status-mappings', 'freshStatuses']] },
  { name: 'Jira statuses without a row', rule: { direction: 'BIDIRECTIONAL', statusMappings: [defaultRow] }, jiraStatuses: ['To Do', 'Blocked'],
    expected: [[/^Jira statuses without a row/, 'wizard-status-mappings', 'jiraStatuses']] },
  { name: 'label filter without a mapping', rule: { direction: 'BIDIRECTIONAL', statusMappings: [defaultRow], labelTagFilter: { mode: 'DENY', patterns: ['x'] } },
    expected: [[/tags filter has no effect/, 'wizard-label-tag-filter-mode', 'form']] },
  { name: 'dates without a time zone', rule: fieldsRule({ freshField: 'x' }, { fieldMappings: [summaryMapping,
    { jiraField: 'duedate', freshField: 'due', direction: 'BIDIRECTIONAL' }, { jiraField: 'customfield_2', freshField: 'planned_end', direction: 'BIDIRECTIONAL' }] }),
    jiraFields: [{ id: 'duedate', name: 'Due date', schema: { type: 'date' } }, { id: 'customfield_2', name: 'End', schema: { type: 'date' } }],
    zonelessDates: ['due', 'planned_end'], expected: [[/time zone of dates/, 'wizard-field-row-1', 'dates']] },
  numeric('empty default or fallback', { valueMapping: [{ from: 'P1', to: 'High (ID: 3)' }], emptyFallback: '' }, /empty default or fallback/),
  numeric('fallback read as another option row', { valueMapping: [{ from: '1', to: '3' }, { from: '2', to: 'Medium (ID: 2)' }, { from: '3', to: 'Low (ID: 1)' }],
    emptyFallback: 'High (ID: 3)' }, /is read as the Jira value of the option row/),
  numeric('fallback without an id', { valueMapping: [{ from: 'P2', to: 'X (ID: 2)' }], emptyFallback: 'High' }, /"High" has none/),
  numeric('no option rows, to Freshworks', {}, /has no option rows/),
  numeric('no option rows, to Jira', {}, /has no option row with a Freshworks value/, 'FRESH_TO_JIRA'),
  numeric('only option rows without a Freshworks value, to Jira', { valueMapping: [{ from: 'P1', to: '' }] }, /has no option row with a Freshworks value/, 'FRESH_TO_JIRA'),
  numeric('option row without a value, which fails', { valueMapping: [{ from: 'P3', to: '' }] }, /that value fails the sync/),
  numeric('option row without a value, which clears', { freshField: 'product_id', valueMapping: [{ from: 'P3', to: '' }] }, /that value clears the product/),
  numeric('option row without a Jira value', { valueMapping: [{ from: 'P1', to: 'High (ID: 3)' }, { from: '', to: 'Medium (ID: 2)' }] }, /has no Jira value/),
  numeric('option row without an id, to Freshworks', { valueMapping: [{ from: 'P1', to: 'High' }] }, /so those values fail the sync/),
  numeric('option row without an id, to Jira', { valueMapping: [{ from: 'P1', to: 'High' }] }, /so those rows never match/, 'FRESH_TO_JIRA'),
  { name: 'field the product lacks, written', rule: fieldsRule({ freshField: 'category' }), platform: 'freshdesk',
    expected: [[/is not a Freshdesk ticket field .*refuses every create or update/, 'wizard-field-row-1', 'product']] },
  { name: 'field the product lacks, only read', rule: fieldsRule({ freshField: 'company_id', direction: 'FRESH_TO_JIRA' }), platform: 'freshservice',
    expected: [[/never reads a value/, 'wizard-field-row-1', 'product']] },
  { name: 'workspace_id on update', rule: fieldsRule({ freshField: 'workspace_id', direction: 'JIRA_TO_FRESH' }), platform: 'freshservice',
    expected: [[/set only when a ticket is created/, 'wizard-field-row-1', 'product']] },
  { name: 'resolve field the product lacks', rule: { direction: 'BIDIRECTIONAL', statusMappings: [defaultRow],
    freshResolveFields: [{ field: 'cf_resolution', value: 'Done' }, { field: 'resolution_notes', value: 'Done' }] }, platform: 'freshdesk',
    expected: [[/^Fields on resolve \/ close: resolution_notes/, 'wizard-resolve-field-1', 'product']] },
];

const warningsOf = (c: Case): Warning[] => plain(collectWizardWarnings(c.rule, c.jiraFields ?? [], c.createMeta ?? null, c.freshStatuses ?? [],
  c.zonelessDates ?? [], c.platform ?? '', c.jiraStatuses ?? []));

test('every kind of warning says what it is about in a few words, names the element it leads to and the check that found it', () => {
  for (const c of CASES) {
    const warnings = warningsOf(c);
    assert.deepEqual(warnings.map(w => w.focusId), c.expected.map(([, id]) => id), c.name);
    warnings.forEach((w, i) => {
      assert.match(w.message, c.expected[i][0], c.name);
      assert.equal(w.check, c.expected[i][2], c.name);
      assert.ok(w.subject.trim(), `${c.name}: a subject`);
      assert.ok(w.summary.trim(), `${c.name}: a summary`);
      assert.ok(w.summary.length <= 80, `${c.name}: a summary of ${w.summary.length} characters`);
      assert.doesNotMatch(w.summary, /\.$/, `${c.name}: no trailing period`);
    });
  }
});

// --- The elements in the markup ----------------------------------------------------------------------

interface Element { name: string; attrs: Record<string, string>; parents: Element[]; text: string }

/** The elements of public/index.html with the ones around each, outermost first, and the text inside them. */
function elements(): Element[] {
  const found: Element[] = [];
  const open: Element[] = [];
  const parser = new Parser({
    onopentag(name, attrs) {
      const element = { name, attrs, parents: [...open], text: '' };
      found.push(element);
      open.push(element);
    },
    ontext(text) { for (const element of open) element.text += text; },
    onclosetag() { open.pop(); },
  });
  parser.write(html);
  parser.end();
  return found;
}

const inEditor = (element: Element) => element.parents.some(p => p.attrs.id === 'wizard-dialog');

test('every element a warning leads to is in the markup of its stage and can take the focus', () => {
  const all = elements();
  const warnings = CASES.flatMap(warningsOf);
  for (const { focusId, stage } of warnings) {
    const found = all.filter(element => {
      if (element.attrs.id === focusId) return true;
      const prefix = /^'([^']+)' \+ idx$/.exec(element.attrs[':id'] ?? '')?.[1];
      return !!prefix && focusId.startsWith(prefix) && /^\d+$/.test(focusId.slice(prefix.length));
    });
    assert.equal(found.length, 1, `${focusId}: one element`);
    const [element] = found;
    assert.ok(inEditor(element), `${focusId}: in the rule editor`);
    assert.ok(element.parents.some(p => p.attrs['x-show'] === `wizardTab === '${stage}'`), `${focusId}: in the ${stage} stage`);
    assert.ok(['input', 'select', 'textarea', 'button'].includes(element.name) || element.attrs.tabindex === '-1', `${focusId}: can take the focus`);
    if (element.attrs[':id']) {
      assert.ok(element.parents.some(p => p.name === 'template' && /^\(\w+, idx\) in /.test(p.attrs['x-for'] ?? '')), `${focusId}: idx is the row index`);
    }
  }
  const summary = all.find(element => element.attrs.id === 'wizard-warnings')!;
  assert.equal(summary.attrs.popover, 'auto');
  assert.ok(inEditor(summary), 'the summary opens inside the editor');
});

// --- The dashboard ------------------------------------------------------------------------------------

/** Metadata the editor loads when it opens. */
function metadata(url: string, createFields: unknown[]): unknown {
  if (url.startsWith('/api/connections')) {
    return { connections: [{ id: 'j1', type: 'jira', name: 'Jira', config: {} }, { id: 'f1', type: 'fresh', name: 'Fresh', config: { platform: 'freshservice' } }] };
  }
  if (url.startsWith('/api/jira/project/')) {
    return { fields: [{ id: 'summary', name: 'Summary', schema: { type: 'string', system: 'summary' } },
      { id: 'customfield_1', name: 'Team', custom: true, schema: { type: 'option-with-child' } }],
    issueTypes: [{ id: '10', name: 'Task', subtask: false }] };
  }
  if (url.startsWith('/api/jira/createmeta')) return { issueTypeId: '10', fields: createFields, truncated: false };
  if (url.startsWith('/api/jira/')) return { projects: [], issueTypes: [], statuses: [], priorities: [] };
  if (url.startsWith('/api/fresh/metadata')) return { fields: [], departments: [], groups: [], statuses: [] };
  if (url.startsWith('/api/integrations/templates')) return { templates: [] };
  return { success: true };
}

function dashboard(createFields: unknown[] = customer) {
  const context = vm.createContext({
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { hidden: false, documentElement: { classList: { contains: () => false } } },
    window: { location: { origin: 'http://127.0.0.1:3000', assign: () => {}, replace: () => {} }, addEventListener: () => {} },
    Headers,
    URL,
    console: { ...console, error: () => {}, warn: () => {} },
    setInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    requestAnimationFrame: (callback: () => void) => { setImmediate(callback); },
  });
  const app = loadSyncApp(context);
  const requests: string[] = [];
  context.apiRequest = async (url: string, init: { method?: string } = {}) => {
    requests.push(`${init.method || 'GET'} ${url}`);
    return { ok: true, status: 200, json: async () => metadata(url, createFields) };
  };
  const asked: unknown[] = [];
  app.askConfirm = async (request: unknown) => { asked.push(request); return false; };
  app.notify = () => {};
  app.$refs = {};
  app.$nextTick = async (callback: () => void) => { await Promise.resolve(); callback(); };
  return { app, context, requests, asked };
}

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

/** A saved rule without a warning, apart from the required Jira field "Customer" of the create screen. */
const savedRule = (changes: Record<string, unknown> = {}) => ({
  id: 'r1', name: 'Service desk', enabled: true, jiraProjectKey: 'SD', jiraIssueType: 'Task', jiraConnectionId: 'j1', freshConnectionId: 'f1',
  freshTicketType: 'Incident', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
  statusMappings: [{ jiraStatus: 'To Do', freshStatus: 2, isCreationDefault: true }, { jiraStatus: 'Done', freshStatus: 4, isCreationDefault: false }],
  priorityMappings: [{ jiraPriority: 'High', freshPriority: 3 }],
  fieldMappings: [{ jiraField: 'summary', freshField: 'subject', direction: 'BIDIRECTIONAL' }],
  userSync: { autoMapByEmail: false, userMappings: [] }, issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
  triggerFilters: { jiraFilters: { all: [], newItems: [], synced: [] } },
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
  ...changes,
});

/** A saved rule with warnings on four stages, listed out of stage order by the warning rules. */
const faultyRule = () => savedRule({
  statusMappings: [{ jiraStatus: 'To Do', freshStatus: 2, isCreationDefault: true }, { jiraStatus: 'To Do', freshStatus: 2, isCreationDefault: false }],
  priorityMappings: [{ jiraPriority: 'High', freshPriority: 3 }, { jiraPriority: 'High', freshPriority: 3 }],
  labelTagFilter: { mode: 'DENY', patterns: ['x'] },
  fieldMappings: [{ jiraField: 'customfield_1', freshField: 'cf_team', direction: 'BIDIRECTIONAL' }],
  freshResolveFields: [{ field: 'company_id', value: 'x' }],
});

test('the summary groups the warnings by stage, in the order of the stages and titled as their tabs', async () => {
  const d = dashboard();
  d.app.openWizardEdit(faultyRule());
  await flush();
  const warnings: Warning[] = plain(d.app.wizardWarnings);
  const groups: Group[] = plain(d.app.wizardWarningGroups);

  const tabs = elements().filter(e => e.name === 'button' && /^wizardTab === '\w+' \? 'step' : null$/.test(e.attrs[':aria-current'] ?? ''))
    .map(e => ({ stage: /'(\w+)'/.exec(e.attrs[':aria-current'])![1], title: e.text.replace(/\s+/g, ' ').trim() }));
  assert.equal(tabs.length, 6);
  const expected = tabs.filter(tab => warnings.some(w => w.stage === tab.stage));
  assert.deepEqual(expected.map(tab => tab.stage), ['features', 'statuses', 'priorities', 'fields']);
  assert.deepEqual(groups.map(({ stage, title }) => ({ stage, title })), expected, 'a stage without a warning is left out');
  for (const group of groups) assert.deepEqual(group.warnings, warnings.filter(w => w.stage === group.stage), group.stage);
  assert.equal(groups.flatMap(g => g.warnings).length, warnings.length, 'every warning is listed once');
  assert.ok(groups.some(g => g.warnings.length > 1), 'a group of several');

  const clean = dashboard([]);
  clean.app.openWizardEdit(savedRule());
  await flush();
  assert.deepEqual(plain(clean.app.wizardWarningGroups), []);
});

test('the summary follows the rows: a removed or moved row changes what is listed and where it leads', async () => {
  const d = dashboard([]);
  d.app.openWizardEdit(savedRule({ statusMappings: [{ jiraStatus: 'To Do', freshStatus: 2, isCreationDefault: true },
    { jiraStatus: 'Done', freshStatus: 4 }, { jiraStatus: 'Doing', freshStatus: 3 }, { jiraStatus: 'To Do', freshStatus: 2 }] }));
  await flush();
  const listed = () => plain((d.app.wizardWarningGroups as Group[]).flatMap(g => g.warnings).map(w => [w.subject, w.focusId]));
  assert.deepEqual(listed(), [['Status row 4 (To Do ⟷ 2)', 'wizard-status-row-3']]);

  d.app.removeStatusMappingRow(1); // an earlier row that has nothing to do with it
  assert.deepEqual(listed(), [['Status row 3 (To Do ⟷ 2)', 'wizard-status-row-2']]);

  const rows = d.app.wizardForm.statusMappings;
  [rows[1], rows[2]] = [rows[2], rows[1]];
  assert.deepEqual(listed(), [['Status row 2 (To Do ⟷ 2)', 'wizard-status-row-1']]);

  d.app.removeStatusMappingRow(1); // the duplicate itself
  assert.deepEqual(listed(), []);
});

interface Node { parentElement: Node | null; details: boolean; open: boolean; closest(selector: string): Node | null }

test('choosing a warning closes the summary, shows its stage, opens the sections around it and focuses it, and changes nothing else', async () => {
  const d = dashboard();
  d.app.openWizardEdit(faultyRule());
  await flush();
  /** The nearest <details> from `from` outwards, `from` included, as Element.closest finds it. */
  const nearestDetails = (from: Node | null): Node | null => !from || from.details ? from : nearestDetails(from.parentElement);
  const node = (parentElement: Node | null, details = false): Node => ({
    parentElement, details, open: false,
    closest(selector: string) {
      assert.equal(selector, 'details');
      return nearestDetails(this);
    },
  });
  // Two collapsed sections, one inside the other, around the element.
  const outer = node(null, true);
  const inner = node(node(outer), true);
  const events: unknown[] = [];
  const element = Object.assign(node(node(inner)), {
    scrollIntoView: () => { events.push('scroll'); },
    focus: (options: unknown) => { events.push(['focus', plain(options), outer.open, inner.open]); },
  });
  const summary = { hidePopover: () => { events.push(['close summary', d.app.wizardTab]); } };
  d.context.document.getElementById = (id: string) =>
    id === 'wizard-warnings' ? summary : id === 'wizard-label-tag-filter-mode' ? element : null;

  const warning = (d.app.wizardWarnings as Warning[]).find(w => w.focusId === 'wizard-label-tag-filter-mode')!;
  const form = plain(d.app.wizardForm);
  const sent = d.requests.length;
  assert.equal(d.app.wizardTab, 'general');
  assert.equal(d.app.isWizardDirty(), false);
  d.app.openWizardWarning(warning);
  await flush();
  assert.equal(d.app.wizardTab, 'features');
  // The summary closes first: closing gives the focus back to its button, which would undo an earlier focus.
  assert.deepEqual(events, [['close summary', 'general'], 'scroll', ['focus', { preventScroll: true, focusVisible: true }, true, true]]);
  assert.equal(d.requests.length, sent, 'no request');
  assert.deepEqual(plain(d.app.wizardForm), form);
  assert.equal(d.app.isWizardDirty(), false);
  assert.deepEqual(d.asked, []);
  assert.equal(d.app.wizardOpen, true);

  // An unsaved value stays, also on the way to the Field mappings stage.
  d.app.wizardForm.name = 'Renamed';
  const fields = (d.app.wizardWarnings as Warning[]).find(w => w.stage === 'fields')!;
  d.app.openWizardWarning(fields);
  await flush();
  assert.equal(d.app.wizardTab, 'fields');
  assert.equal(d.app.wizardForm.name, 'Renamed');
  assert.equal(d.app.isWizardDirty(), true);
  assert.equal(d.requests.length, sent, 'no request');
  assert.deepEqual(d.asked, []);
});

test('a duplicated rule lists the same warnings as the rule it copies, and going to one sends nothing', async () => {
  const edited = dashboard();
  edited.app.openWizardEdit(faultyRule());
  await flush();
  const copy = dashboard();
  copy.app.openWizardDuplicate(faultyRule());
  await flush();
  assert.equal(copy.app.wizardDuplicate, true);
  assert.ok(edited.app.wizardWarningGroups.length > 1);
  assert.deepEqual(plain(copy.app.wizardWarningGroups), plain(edited.app.wizardWarningGroups));

  copy.context.document.getElementById = () => null;
  const sent = copy.requests.length;
  for (const warning of (copy.app.wizardWarningGroups as Group[]).flatMap(g => g.warnings)) {
    copy.app.openWizardWarning(warning);
    await flush();
    assert.equal(copy.app.wizardTab, warning.stage);
  }
  assert.equal(copy.requests.length, sent);
  assert.equal(copy.app.isWizardDirty(), false);
  assert.deepEqual(copy.asked, []);
});
