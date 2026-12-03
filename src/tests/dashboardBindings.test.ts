import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { Parser } from 'htmlparser2';
import { dashboardHtml as html, loadSyncApp } from './helpers/dashboardHarness.js';

// Allowlist of known nested x-data scopes outside <template> in public/index.html.
const ALLOWED_LOCAL_SCOPES: Record<string, Record<string, unknown>> = {
  "{ open: false, search: '' }": { open: false, search: 'a' },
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
  context.localScope = { open: false, search: 'a' };
  assert.throws(() => vm.runInContext('with (app) { with (localScope) { (search && !filteredJiraProjectss(search)) } }', context), { name: 'ReferenceError' });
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
 * `syncApp()` object, plus the `lineChart()` object inside `x-data="lineChart(...)"`. Returns the names
 * that are not functions there and how many calls were checked inside a chart.
 */
function missingCalls(markup: string, app: Record<string, unknown>, chart: Record<string, unknown>) {
  const missing = new Set<string>();
  const scopes: Array<'app' | 'chart'> = ['app'];
  let chartCalls = 0;
  const parser = new Parser({
    onopentag(_name, attrs) {
      const xData = attrs['x-data'];
      const scope = xData?.startsWith('lineChart(') ? 'chart' : scopes.at(-1)!;
      scopes.push(scope);
      for (const [attr, value] of Object.entries(attrs)) {
        if (attr === 'x-data' || !/^(x-|[:@])/.test(attr)) continue;
        for (const name of calledNames(value)) {
          if (JS_NAMES.has(name)) continue;
          if (scope === 'chart') chartCalls++;
          const found = typeof app[name] === 'function' || (scope === 'chart' && typeof chart[name] === 'function');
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
  return { missing: [...missing], chartCalls };
}

test('every function called from the dashboard markup exists in the scope it runs in', () => {
  const context = createDashboardContext();
  const chart = vm.runInContext("lineChart({ id: 'c', title: 'C', type: 'line', series: [] })", context);
  const { missing, chartCalls } = missingCalls(html, context.app, chart);
  assert.deepEqual(missing, []);
  assert.ok(chartCalls > 0, 'the lineChart() subtree was checked');
});

test('the markup call check reports unknown functions, calls outside a chart scope and ignores string contents', () => {
  const context = createDashboardContext();
  const chart = vm.runInContext("lineChart({ id: 'c', title: 'C', type: 'line', series: [] })", context);
  const markup = `<div @click="notAMethod()" :title="'say(' + formatDate(x)"></div>
    <span x-text="onKey($event)"></span>
    <section x-data="lineChart(chart)"><b x-text="totalText(active)" :style="'background:var(--x)'"></b></section>`;
  const { missing, chartCalls } = missingCalls(markup, context.app, chart);
  assert.deepEqual(missing.sort(), ['notAMethod', 'onKey']);
  assert.equal(chartCalls, 1);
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
