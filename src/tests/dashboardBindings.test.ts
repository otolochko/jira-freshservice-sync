import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { Parser, parseDocument } from 'htmlparser2';
import { dashboardHtml as html, loadSyncApp, loadWebModule } from './helpers/dashboardHarness.js';

/** A new searchable dropdown object (`x-data="searchSelect"`), from the shipped source. */
const newSearchSelect = (): Record<string, unknown> => loadWebModule('src/web/searchSelect.ts').searchSelect();

// Allowlist of known nested x-data scopes outside <template> in public/index.html.
const ALLOWED_LOCAL_SCOPES: Record<string, Record<string, unknown>> = {
  // The searchable dropdowns of the rule editor, with a typed search so the "use custom key" checks run.
  searchSelect: { ...newSearchSelect(), search: 'a' },
  // The Queue page throughput chart: the initial state of a lineChart() object.
  'lineChart(queueChart)': { days: [], hasData: false, active: null, showTable: false }
};

function createDashboardContext() {
  const context = vm.createContext({
    sessionStorage: { getItem: () => '' },
    localStorage: { getItem: () => '', setItem: () => {} },
    document: { documentElement: { classList: { contains: () => false } } },
    window: { addEventListener: () => {} },
    console,
    setInterval: () => {},
  });
  context.app = loadSyncApp(context);
  return context;
}

test('x-model and x-show bindings outside templates evaluate against the initial dashboard state', () => {
  const context = createDashboardContext();

  // Alpine evaluates these as soon as the page loads; content of <template x-if/x-for> is rendered later.
  const bindings: Array<{ expression: string; localScope: Record<string, unknown> }> = [];
  const seen = new Set<string>();
  const scopeStack: Array<Record<string, unknown> | null> = [];
  let templateDepth = 0;
  const parser = new Parser({
    onopentag(name, attrs) {
      if (name === 'template') {
        templateDepth++;
        return;
      }
      if (templateDepth > 0) return;

      const xData = attrs['x-data'];
      let scopeEntry: Record<string, unknown> | null = null;
      if (xData && xData !== 'syncApp()') {
        const allowed = ALLOWED_LOCAL_SCOPES[xData.trim()];
        assert.ok(allowed, `Unexpected nested x-data scope outside <template>: ${xData}`);
        scopeEntry = allowed;
      }
      scopeStack.push(scopeEntry);

      const localScope = Object.assign({}, ...scopeStack.filter(Boolean));
      for (const attribute of ['x-model', 'x-show']) {
        const expr = attrs[attribute];
        if (!expr) continue;
        const key = `${JSON.stringify(localScope)}::${expr}`;
        if (seen.has(key)) continue;
        seen.add(key);
        bindings.push({ expression: expr, localScope });
      }
    },
    onclosetag(name) {
      if (name === 'template') {
        templateDepth--;
        return;
      }
      if (templateDepth === 0) scopeStack.pop();
    }
  });
  parser.write(html);
  parser.end();
  assert.equal(scopeStack.length, 0, 'HTML tag stack should remain balanced');
  assert.ok(bindings.length > 50, 'expected to find the dashboard bindings');

  const failures: string[] = [];
  for (const { expression, localScope } of bindings) {
    context.localScope = localScope;
    try {
      vm.runInContext(`with (app) { with (localScope) { (${expression}) } }`, context);
    } catch (error) {
      failures.push(`${expression}: ${(error as Error).name}: ${(error as Error).message}`);
    }
  }
  assert.deepEqual(failures, []);
});

test('dashboard binding evaluator fails on genuine ReferenceErrors and out-of-scope local variables', () => {
  const context = createDashboardContext();
  context.localScope = {};
  assert.throws(() => vm.runInContext('with (app) { with (localScope) { (nonExistentTopLevelVar) } }', context), { name: 'ReferenceError' });
  assert.throws(() => vm.runInContext('with (app) { with (localScope) { (open) } }', context), { name: 'ReferenceError' });
  context.localScope = ALLOWED_LOCAL_SCOPES.searchSelect;
  assert.equal(vm.runInContext('with (app) { with (localScope) { (offersCustomJiraProject(search)) } }', context), true);
  assert.throws(() => vm.runInContext('with (app) { with (localScope) { (offersCustomJiraProjectss(search)) } }', context), { name: 'ReferenceError' });
});

test('the dashboard root does not call init() from x-init (Alpine 3 already calls it, a second call doubles polling and watchers)', () => {
  const xInits: string[] = [];
  let rootFound = false;
  const parser = new Parser({
    onopentag(_name, attrs) {
      if (attrs['x-data'] === 'syncApp()') {
        rootFound = true;
        assert.equal(attrs['x-init'], undefined, 'the syncApp() root must not have x-init');
      }
      if (attrs['x-init'] !== undefined) xInits.push(attrs['x-init']);
    }
  });
  parser.write(html);
  parser.end();
  assert.ok(rootFound, 'expected the x-data="syncApp()" root element');
  assert.deepEqual(xInits.filter((expr) => /(^|[^.\w])init\(\)/.test(expr)), []);
});

/** Names called as plain functions (`name(`) in Alpine attributes; string literals are removed first. */
function calledNames(expression: string): string[] {
  const code = expression
    .replace(/`(?:\\.|[^`\\])*`/g, (literal) => [...literal.matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1]).join(' '))
    .replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, "''");
  return [...code.matchAll(/(?<![\w$.])([A-Za-z_][\w$]*)\s*\(/g)].map((m) => m[1]);
}

const JS_NAMES = new Set(['if', 'in', 'typeof', 'String', 'Number', 'Boolean', 'Array', 'Object', 'Math', 'Date', 'JSON', 'parseInt', 'parseFloat', 'encodeURIComponent']);

/**
 * Checks every function called from an Alpine attribute of `markup` against the scope it runs in: the
 * `syncApp()` object, plus the `lineChart()` object inside `x-data="lineChart(...)"` and the `searchSelect`
 * object inside `x-data="searchSelect"`. The dashboard method a dropdown's `choose(method, value)` applies is
 * checked like a call. Returns the names that are not functions there and how many calls were checked inside a
 * chart and inside a dropdown.
 */
function missingCalls(markup: string, app: Record<string, unknown>, chart: Record<string, unknown>, select: Record<string, unknown>) {
  const missing = new Set<string>();
  // The objects each open element's expressions can call into, innermost last.
  const scopes: Array<Array<Record<string, unknown>>> = [[app]];
  let chartCalls = 0;
  let selectCalls = 0;
  const parser = new Parser({
    onopentag(_name, attrs) {
      const xData = attrs['x-data']?.trim();
      const outer = scopes.at(-1)!;
      const scope = xData?.startsWith('lineChart(') ? [...outer, chart] : xData === 'searchSelect' ? [...outer, select] : outer;
      scopes.push(scope);
      for (const [attr, value] of Object.entries(attrs)) {
        if (attr === 'x-data' || !/^(x-|[:@])/.test(attr)) continue;
        const applied = [...value.matchAll(/(?<![\w$.])choose\(\s*([A-Za-z_$][\w$]*)\s*,/g)].map((m) => m[1]);
        for (const name of [...calledNames(value), ...applied]) {
          if (JS_NAMES.has(name)) continue;
          if (scope.includes(chart)) chartCalls++;
          if (scope.includes(select)) selectCalls++;
          const found = scope.some((object) => typeof object[name] === 'function');
          if (!found) missing.add(name);
        }
      }
    },
    onclosetag() {
      scopes.pop();
    },
  }, { recognizeSelfClosing: true });
  parser.write(markup);
  parser.end();
  return { missing: [...missing], chartCalls, selectCalls };
}

test('every function called from the dashboard markup exists in the scope it runs in', () => {
  const context = createDashboardContext();
  const chart = vm.runInContext("lineChart({ id: 'c', title: 'C', type: 'line', series: [] })", context);
  const { missing, chartCalls, selectCalls } = missingCalls(html, context.app, chart, newSearchSelect());
  assert.deepEqual(missing, []);
  assert.ok(chartCalls > 0, 'the lineChart() subtree was checked');
  assert.ok(selectCalls > 0, 'the searchSelect subtrees were checked');
});

test('the markup call check reports unknown functions, calls outside a chart or dropdown scope and ignores string contents', () => {
  const context = createDashboardContext();
  const chart = vm.runInContext("lineChart({ id: 'c', title: 'C', type: 'line', series: [] })", context);
  const markup = `<div @click="notAMethod()" :title="'say(' + formatDate(x)"></div>
    <span x-text="onKey($event)"></span>
    <section x-data="lineChart(chart)"><b x-text="totalText(active)" :style="'background:var(--x)'"></b></section>
    <i @click="toggle('ref')"></i>
    <div x-data="searchSelect"><b @click="toggle('ref')"></b><b @click="choose(selectJiraProject, p)"></b><b @click="choose(notAChoice, p)"></b></div>`;
  const { missing, chartCalls, selectCalls } = missingCalls(markup, context.app, chart, newSearchSelect());
  assert.deepEqual(missing.sort(), ['notAChoice', 'notAMethod', 'onKey', 'toggle']);
  assert.equal(chartCalls, 1);
  assert.equal(selectCalls, 5);
});

test('a select whose options come from x-for marks the selected option itself (x-model alone loses it when the options change)', () => {
  // Alpine sets the select's value when the model changes, not when x-for re-renders its options (statuses arriving
  // after the rule opened): the browser then shows another option than the one stored. `:selected` on the option
  // re-applies the stored value on every render.
  const missing: string[] = [];
  const selects: Array<{ model: string; line: number; options: Array<Record<string, string>> }> = [];
  let current: (typeof selects)[number] | null = null;
  // Templates opened inside the current select: true for x-for (its options are rendered by the loop).
  const templates: boolean[] = [];
  const parser = new Parser({
    onopentag(name, attrs) {
      if (name === 'select') {
        const model = Object.entries(attrs).find(([key]) => key === 'x-model' || key.startsWith('x-model.'))?.[1];
        current = model ? { model, line: html.slice(0, parser.startIndex).split('\n').length, options: [] } : null;
        if (current) selects.push(current);
        templates.length = 0;
      } else if (name === 'template' && current) {
        templates.push(Boolean(attrs['x-for']));
      } else if (name === 'option' && current && templates.includes(true)) {
        current.options.push(attrs);
      }
    },
    onclosetag(name) {
      if (name === 'template' && current) templates.pop();
      if (name === 'select') current = null;
    }
  }, { lowerCaseAttributeNames: false });
  parser.write(html);
  parser.end();

  const looped = selects.filter(select => select.options.length > 0);
  assert.ok(looped.length >= 10, `found ${looped.length} selects with x-for options`);
  for (const select of looped) {
    if (!select.options.every(option => option[':selected'])) missing.push(`line ${select.line}: ${select.model}`);
  }
  assert.deepEqual(missing, [], 'selects with x-for options and no :selected');
});

test('a searchable dropdown opens with an empty search and focuses its input, and closes after a choice', async () => {
  const focused: string[] = [];
  const select = { ...newSearchSelect(), search: 'old' } as Record<string, any>;
  select.$refs = { input: { focus: () => focused.push('input') } };
  select.$nextTick = (callback: () => void) => Promise.resolve().then(callback);

  select.toggle('input');
  await Promise.resolve();
  assert.deepEqual([select.open, select.search, focused], [true, '', ['input']]);
  select.search = 'typed';
  select.toggle('input');
  await Promise.resolve();
  assert.deepEqual([select.open, select.search, focused], [false, 'typed', ['input']], 'closing keeps the search and focuses nothing');
  select.toggle();
  assert.deepEqual([select.open, select.search], [true, ''], 'without a ref it only opens');
  select.toggle('missing');
  select.toggle('missing');
  await Promise.resolve();
  assert.equal(select.open, true, 'a ref that is not there is skipped');

  const chosen: unknown[] = [];
  select.choose((value: unknown) => chosen.push(value), { key: 'SD' });
  assert.deepEqual([chosen, select.open], [[{ key: 'SD' }], false]);
  select.open = true;
  const row = { jiraField: '' };
  select.assign(row, 'jiraField', 'summary');
  assert.deepEqual([row, select.open], [{ jiraField: 'summary' }, false]);
});

/** Sample inputs for the JQL test result lines. */
const JQL_TESTS = [
  { result: { valid: true, count: 12, sampleKeys: ['SD-1', 'SD-2'], jql: 'project = SD', error: null }, error: '' },
  { result: { valid: true, count: 1, sampleKeys: [], jql: '', error: null }, error: '' },
  { result: { valid: false, count: null, sampleKeys: [], jql: 'x', error: 'Bad JQL' }, error: '' },
  { result: null, error: 'HTTP 500' },
];

/** Schedules in each zone, every day and Monday to Friday (the sample clock is a Sunday: paused, with a reason). */
const scheduleForms = (zones: string[]) => zones.flatMap(scheduleTimezone => [[0, 1, 2, 3, 4, 5, 6], [1, 2, 3, 4, 5]]
  .map(workingDays => ({ form: { scheduleTimezone, workingHoursFrom: '09:00', workingHoursTo: '18:00', workingDays } })));

/**
 * The expressions of the rule editor rewritten for the Alpine CSP build, each next to the expression it replaced and
 * the inputs to compare them on. `value`: both give the same value; `truthy`: the same truthiness (x-show); `state`:
 * the handlers leave the same labels/tags filter.
 */
const REWRITTEN: Array<{ before: string; after: string; compare: 'value' | 'truthy' | 'state'; inputs: Array<Record<string, any>> }> = [
  { before: "wizardForm.jiraProjectKey ? getJiraProjectLabel(wizardForm.jiraProjectKey).replace(/^\\[.*?\\]\\s*/, '') : 'Select Jira Project...'",
    after: "wizardForm.jiraProjectKey ? jiraProjectName(wizardForm.jiraProjectKey) : 'Select Jira Project...'", compare: 'value',
    inputs: ['', 'SD', 'sd', 'NOPE', '[X] Y'].map(projectKey => ({ form: { jiraProjectKey: projectKey } })) },
  { before: 'search && !filteredJiraProjects(search).some(p => p.key.toLowerCase() === search.toLowerCase() || p.name.toLowerCase() === search.toLowerCase())',
    after: 'offersCustomJiraProject(search)', compare: 'truthy',
    inputs: ['', 'sd', 'SD', 'Service', 'service desk', 'Service Desk ', 'ops', 'zzz'].map(search => ({ scope: { search } })) },
  { before: 'search && !filteredJiraIssueTypes(search).some(t => t.name.toLowerCase() === search.toLowerCase())',
    after: 'offersCustomJiraIssueType(search)', compare: 'truthy', inputs: ['', 'task', 'Task', 'Tas', 'Task ', 'Epic'].map(search => ({ scope: { search } })) },
  { before: 'search && !filteredJiraFields(search).some(f => f.id.toLowerCase() === search.toLowerCase() || f.name.toLowerCase() === search.toLowerCase())',
    after: 'offersCustomField(filteredJiraFields(search), search)', compare: 'truthy',
    inputs: ['', 'summary', 'Summary', 'customfield_10001', 'team', 'Team ', 'x'].map(search => ({ scope: { search } })) },
  { before: 'search && !filteredFreshFields(search).some(f => f.id.toLowerCase() === search.toLowerCase() || f.name.toLowerCase() === search.toLowerCase())',
    after: 'offersCustomField(filteredFreshFields(search), search)', compare: 'truthy',
    inputs: ['', 'subject', 'cf_team', 'CF_TEAM', 'Team', 'x'].map(search => ({ scope: { search } })) },
  { before: 'search.trim() && !filterFieldOptions(sd.fieldSide, search).some(f => f.id.toLowerCase() === search.trim().toLowerCase())',
    after: 'offersCustomFilterField(sd.fieldSide, search)', compare: 'truthy',
    inputs: ['jira', 'fresh'].flatMap(fieldSide => ['', '  ', 'labels', ' Labels ', 'group_id', 'group', 'tags', 'zzz'].map(search => ({ scope: { sd: { fieldSide }, search } }))) },
  { before: 'filterScopes.filter(s => s.side === sd.side)', after: 'filterScopesOf(sd.side)', compare: 'value',
    inputs: ['jiraFilters', 'freshFilters'].map(side => ({ scope: { sd: { side } } })) },
  { before: "jiraFields.filter(f => f.id.startsWith('customfield_'))", after: 'jiraCustomFieldOptions', compare: 'value', inputs: [{}] },
  { before: "freshFields.filter(f => f.id.startsWith('cf_'))", after: 'freshCustomFieldOptions', compare: 'value', inputs: [{}] },
  { before: "jiraUserLabel(um.jiraAccountId, um.jiraDisplayName) || (String(um.jiraAccountId || '').trim() ? 'Not in the loaded list' : '')",
    after: 'jiraUserCaption(um)', compare: 'value',
    inputs: [{}, { jiraAccountId: '' }, { jiraAccountId: '  ' }, { jiraAccountId: 'a1' }, { jiraAccountId: ' a1 ' }, { jiraAccountId: 'x9' },
      { jiraAccountId: 'x9', jiraDisplayName: 'Saved' }, { jiraAccountId: 0 }].map(um => ({ scope: { um } })) },
  { before: "freshAgentLabel(um.freshUserId, um.freshName) || (String(um.freshUserId ?? '').trim() ? 'Not in the loaded list' : '')",
    after: 'freshAgentCaption(um)', compare: 'value',
    inputs: [{}, { freshUserId: '' }, { freshUserId: 7 }, { freshUserId: '7' }, { freshUserId: 0 }, { freshUserId: 99 }, { freshUserId: 99, freshName: 'Saved' }]
      .map(um => ({ scope: { um } })) },
  ...['freshDepartmentId', 'freshGroupId', 'freshCompanyId', 'freshProductId', 'freshWorkspaceId', 'pollingIntervalSeconds'].map(key => ({
    before: `o.value === Number(wizardForm.${key})`, after: `optionMatchesNumber(o.value, wizardForm.${key})`, compare: 'value' as const,
    inputs: [2, 60, 0].flatMap(value => [60, '60', '', null, '2', 'x'].map(stored => ({ scope: { o: { value } }, form: { [key]: stored } }))),
  })),
  { before: 'o.value === Number(wizardForm.linkedSweep.closedIntervalMinutes)', after: 'optionMatchesNumber(o.value, wizardForm.linkedSweep.closedIntervalMinutes)',
    compare: 'value', inputs: [60, 1440].flatMap(value => [60, '1440', '', undefined].map(stored => ({ scope: { o: { value } }, form: { linkedSweep: { closedIntervalMinutes: stored } } }))) },
  { before: 'String(st.id) === String(row.freshStatus)', after: 'optionMatchesText(st.id, row.freshStatus)', compare: 'value',
    inputs: [2, 6].flatMap(id => [2, '2', 6, '6', '', null, undefined].map(freshStatus => ({ scope: { st: { id }, row: { freshStatus } } }))) },
  { before: 'String(st.id)', after: "st.id + ''", compare: 'value', inputs: [2, 9000].map(id => ({ scope: { st: { id } } })) },
  { before: "jqlTestLoading || !wizardForm.jiraConnectionId || !String(wizardForm.filterJiraJql || '').trim()", after: 'wizardJqlTestBlocked', compare: 'value',
    inputs: [true, false].flatMap(jqlTestLoading => ['', 'j1'].flatMap(jiraConnectionId => ['', '  ', 'labels = x', null]
      .map(filterJiraJql => ({ app: { jqlTestLoading }, form: { jiraConnectionId, filterJiraJql } })))) },
  ...[
    ["(wizardJqlTest.result?.count === 1 ? '1 matching issue' : wizardJqlTest.result?.count + ' matching issues') + ' (approximate)'", 'wizardJqlMatchText'],
    ["'Sample: ' + (wizardJqlTest.result?.sampleKeys || []).join(', ')", "'Sample: ' + (wizardJqlTest.result && wizardJqlTest.result.sampleKeys || []).join(', ')"],
    ["wizardJqlTest.error || wizardJqlTest.result?.error || 'Jira did not accept the JQL'", "wizardJqlTest.error || wizardJqlTest.result && wizardJqlTest.result.error || 'Jira did not accept the JQL'"],
    ["'JQL sent: ' + (wizardJqlTest.result?.jql || '')", "'JQL sent: ' + (wizardJqlTest.result && wizardJqlTest.result.jql || '')"],
  ].map(([before, after]) => ({ before, after, compare: 'value' as const, inputs: JQL_TESTS.map(jqlTest => ({ jqlTest })) })),
  ...[
    ['wizardJqlTest.result?.valid', 'wizardJqlTest.result && wizardJqlTest.result.valid'],
    ['!wizardJqlTest.result?.valid', '!(wizardJqlTest.result && wizardJqlTest.result.valid)'],
    ['wizardJqlTest.result?.valid && wizardJqlTest.result?.sampleKeys.length', 'wizardJqlTest.result && wizardJqlTest.result.valid && wizardJqlTest.result.sampleKeys.length'],
  ].map(([before, after]) => ({ before, after, compare: 'truthy' as const, inputs: JQL_TESTS.map(jqlTest => ({ jqlTest })) })),
  ...['features', 'statuses', 'priorities', 'fields'].flatMap(stage => [
    { before: `wizardWarnings.some(w => w.stage === '${stage}')`, after: `stageWarnings('${stage}').length`, compare: 'truthy' as const, inputs: [{}, { noDefaultStatus: true }] },
    { before: `wizardWarnings.filter(w => w.stage === '${stage}')`, after: `stageWarnings('${stage}')`, compare: 'value' as const, inputs: [{}, { noDefaultStatus: true }] },
  ]),
  // The card is shown only while there is a preview: its lines are compared there, their x-show everywhere.
  ...['now', 'status', 'reason', 'nextShown'].map(key => ({ before: `schedulePreview?.${key}`, after: `schedulePreviewShown.${key}`, compare: 'value' as const,
    inputs: scheduleForms(['Europe/Kyiv', 'UTC']) })),
  { before: "schedulePreview?.active ? 'status-success' : 'status-skipped'", after: "schedulePreviewShown.active ? 'status-success' : 'status-skipped'", compare: 'value',
    inputs: scheduleForms(['Europe/Kyiv', 'UTC', 'Mars/Olympus']) },
  ...['reason', 'nextShown'].map(key => ({ before: `schedulePreview?.${key}`, after: `schedulePreviewShown.${key}`, compare: 'truthy' as const,
    inputs: scheduleForms(['Europe/Kyiv', 'Mars/Olympus']) })),
  { before: "if ($event.target.value && !wizardForm.labelTagFilter.patterns.length) wizardForm.labelTagFilter.patterns.push('')",
    after: 'onLabelTagFilterModeChange($event.target.value)', compare: 'state',
    inputs: ['', 'ALLOW', 'DENY'].flatMap(mode => [[], ['vip']].map(patterns => ({ scope: { $event: { target: { value: mode } } }, form: { labelTagFilter: { mode, patterns } } }))) },
];

/** Evaluates `expression` on a new dashboard with the rule editor's lists loaded and `input` applied. */
function evaluateInEditor(expression: string, input: Record<string, any>, compare: 'value' | 'truthy' | 'state'): string {
  const context = createDashboardContext();
  const app = context.app;
  Object.assign(app, {
    jiraProjects: [{ key: 'SD', name: 'Service Desk' }, { key: 'OPS', name: 'Operations' }],
    jiraIssueTypes: [{ id: '1', name: 'Task', subtask: false }, { id: '2', name: 'Sub-task', subtask: true }],
    jiraFields: [{ id: 'summary', name: 'Summary' }, { id: 'labels', name: 'Labels' }, { id: 'customfield_10001', name: 'Team' }],
    freshFields: [{ id: 'subject', name: 'Subject' }, { id: 'group', name: 'Group' }, { id: 'cf_team', name: 'Team' }],
    jiraAssignableUsers: [{ accountId: 'a1', displayName: 'Ann', email: 'ann@example.com' }],
    freshAgents: [{ id: 7, name: 'Bob', email: '' }],
    scheduleClock: Date.parse('2026-12-06T10:00:00Z'),
    ...structuredClone(input.app ?? {}),
  });
  Object.assign(app.wizardForm, structuredClone(input.form ?? {}));
  // A status matrix without a default row gives a Status matrix warning.
  if (input.noDefaultStatus) app.wizardForm.statusMappings = [{ jiraStatus: 'To Do', freshStatus: '2', isCreationDefault: false }];
  // The answer as shown: wizardJqlTest checks that it belongs to the form, which these samples do not model.
  if (input.jqlTest) Object.defineProperty(app, 'wizardJqlTest', { get: () => input.jqlTest, configurable: true });
  context.localScope = structuredClone(input.scope ?? {});
  const value = vm.runInContext(compare === 'state'
    ? `with (app) { with (localScope) { ${expression} } }`
    : `with (app) { with (localScope) { (${expression}) } }`, context);
  return JSON.stringify(compare === 'state' ? app.wizardForm.labelTagFilter : compare === 'truthy' ? !!value : value) ?? 'undefined';
}

test('each rewritten rule editor expression gives what the expression it replaced gave', () => {
  let compared = 0;
  for (const { before, after, compare, inputs } of REWRITTEN) {
    for (const input of inputs) {
      assert.equal(evaluateInEditor(after, input, compare), evaluateInEditor(before, input, compare), `${after} on ${JSON.stringify(input)}`);
      compared++;
    }
  }
  assert.ok(compared > 150, `compared ${compared} cases`);
});

test('the Field mappings stage tab shows the stage and loads the field lists of the form\'s project', async () => {
  const { app } = createDashboardContext();
  const loads: unknown[] = [];
  app.loadSchemaMetadata = async (projectKey?: string) => { loads.push(projectKey); };
  app.wizardForm.jiraProjectKey = 'SD';
  await app.openWizardFieldsStage();
  assert.deepEqual([app.wizardTab, loads], ['fields', ['SD']]);
});

test('hidden text in the scrolling body of a dialog is clipped by that body', () => {
  // sr-only is position: absolute: without a positioned ancestor up to the body it gives the whole dialog a scroll range.
  type Node = { name?: string; attribs?: Record<string, string>; parent?: Node | null; children?: Node[] };
  const has = (node: Node, ...names: string[]) => (node.attribs?.class ?? '').split(/\s+/).some(name => names.includes(name));
  const escaped: string[] = [];
  let hidden = 0;
  const visit = (node: Node, dialog: string) => {
    if (node.name === 'dialog') dialog = node.attribs!.id;
    // The rule editor's stages keep their few hidden texts within its first screen.
    if (dialog && dialog !== 'wizard-dialog' && has(node, 'sr-only')) {
      hidden++;
      for (let up = node.parent; up && up.name !== 'dialog' && !has(up, 'relative', 'absolute', 'fixed', 'sticky'); up = up.parent) {
        if (has(up, 'overflow-y-auto', 'overflow-auto')) escaped.push(`${dialog}: ${up.attribs!.class}`);
      }
    }
    for (const child of node.children ?? []) visit(child, dialog);
  };
  visit(parseDocument(html) as unknown as Node, '');
  assert.ok(hidden >= 4, `found ${hidden} hidden texts`);
  assert.deepEqual(escaped, []);
});
