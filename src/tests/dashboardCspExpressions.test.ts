import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import vm from 'node:vm';
import { buildSync } from 'esbuild';
import { Parser as HtmlParser } from 'htmlparser2';
import { builtAsset, dashboardHtml } from './helpers/dashboardHarness.js';

// The dashboard runs the Alpine CSP build (public/vendor/alpinejs/alpine.min.js, a copy of the devDependency
// @alpinejs/csp). It never evaluates code: it parses each x-* expression with its own parser and resolves every
// name in the Alpine scope only. These tests run every expression of public/index.html through that parser, so a
// template edit the CSP build would reject (optional chaining, an arrow function, two statements, a template
// literal, Math or JSON) fails here instead of leaving a dead control in the browser.

const require = createRequire(import.meta.url);
const CSP_PACKAGE = require.resolve('@alpinejs/csp/package.json');
const CSP_VERSION: string = JSON.parse(readFileSync(CSP_PACKAGE, 'utf8')).version;

/** A node of the CSP parser's syntax tree (ESTree-like: Identifier, MemberExpression, CallExpression, ...). */
interface ExprNode {
  type: string;
  [key: string]: any;
}

interface CspParser {
  Tokenizer: new (input: string) => { tokenize(): unknown[] };
  Parser: new (tokens: unknown[]) => { parse(): ExprNode };
  /** The CSP build's evaluator: parses `expression` and returns a function that evaluates it against a scope. */
  generateRuntimeFunction(expression: string): (options: { scope: object; forceBindingRootScopeToFunctions?: boolean }) => unknown;
}

/**
 * The parser and evaluator of the installed @alpinejs/csp, bundled by esbuild and run in its own VM context. The
 * evaluator's safety checks name a few DOM classes; plain stand-ins are enough here.
 */
function loadCspParser(): CspParser {
  const code = buildSync({
    entryPoints: [require.resolve('@alpinejs/csp/src/parser.js')],
    bundle: true,
    format: 'iife',
    globalName: '__cspParser',
    write: false,
    logLevel: 'silent',
  }).outputFiles[0].text;
  const context = vm.createContext({ HTMLIFrameElement: class {}, HTMLScriptElement: class {}, Node: class {} });
  vm.runInContext(code, context);
  return context.__cspParser;
}

const csp = loadCspParser();

/** Parses one expression the way the CSP build does; throws its error for an expression it rejects. */
function parse(expression: string): ExprNode {
  try {
    return new csp.Parser(new csp.Tokenizer(expression).tokenize()).parse();
  } catch (error) {
    throw new Error(`the CSP parser rejects it: ${(error as Error).message}`);
  }
}

/**
 * Runs the dashboard bundle with stubs for the page and returns the components it registers with Alpine.data on
 * alpine:init (the only names an x-data expression can use in the CSP build).
 */
function registeredComponents(): Record<string, (...args: unknown[]) => object> {
  const registry: Record<string, (...args: unknown[]) => object> = {};
  const listeners: Record<string, () => void> = {};
  const context = vm.createContext({
    sessionStorage: { getItem: () => '' },
    localStorage: { getItem: () => '', setItem: () => {} },
    document: {
      documentElement: { classList: { contains: () => false } },
      addEventListener: (type: string, listener: () => void) => { listeners[type] = listener; },
    },
    window: { addEventListener: () => {}, Alpine: { data: (name: string, provider: (...args: unknown[]) => object) => { registry[name] = provider; } } },
    console,
    setInterval: () => {},
  });
  vm.runInContext(builtAsset('dashboard'), context, { filename: 'public/assets/dashboard.js' });
  assert.equal(typeof listeners['alpine:init'], 'function', 'the dashboard registers its components on alpine:init');
  listeners['alpine:init']();
  return registry;
}

/** Arguments for a component that needs some to be created; the names it defines do not depend on them. */
const SAMPLE_ARGUMENTS: Record<string, unknown[]> = {
  lineChart: [{ id: 'c', title: 'C', type: 'line', series: [] }],
};

/**
 * Property and variable names the CSP evaluator refuses at runtime (its `dangerousKeywords`: `constructor`,
 * `setAttribute`, `appendChild`, ...), read from the installed parser so an upgrade brings its own list.
 */
const BLOCKED_NAMES: Set<string> = (() => {
  const source = readFileSync(require.resolve('@alpinejs/csp/src/parser.js'), 'utf8');
  const list = /const dangerousKeywords = new Set\(\[([\s\S]*?)\]\)/.exec(source);
  assert.ok(list, 'the CSP parser still declares dangerousKeywords');
  return new Set([...list[1].matchAll(/'([^']+)'/g)].map(m => m[1]));
})();

/** Alpine magics the markup may use anywhere; `$event` exists only in x-on handlers. */
const MAGICS = new Set(['$el', '$refs', '$nextTick', '$watch', '$dispatch', '$id', '$root', '$data']);

/** Directives whose value is not an expression (class lists, a ref name, a selector). */
const NOT_EVALUATED = new Set(['ref', 'cloak', 'transition', 'ignore', 'teleport']);
/** Directives whose value is one expression evaluated in the element's scope. */
const EVALUATED = new Set(['init', 'show', 'text', 'if', 'effect', 'id', 'modelable']);

type DirectiveKind = 'data' | 'for' | 'model' | 'on' | 'expression';

/** The kind of an Alpine attribute, `null` for a plain attribute; throws for a directive the CSP build lacks. */
function directiveKind(attribute: string): DirectiveKind | 'skip' | null {
  if (attribute.startsWith('@') || attribute.startsWith('x-on:')) return 'on';
  if (attribute.startsWith(':') || attribute.startsWith('x-bind')) return 'expression';
  const name = /^x-([a-z]+)/.exec(attribute)?.[1];
  if (!name) return null;
  if (name === 'data' || name === 'for' || name === 'model') return name;
  if (EVALUATED.has(name)) return 'expression';
  if (NOT_EVALUATED.has(name)) return 'skip';
  // x-html is disabled in the CSP build; x-trap and other plugin directives have no plugin loaded.
  throw new Error(`the directive ${attribute} is not available in the dashboard's Alpine CSP build`);
}

/** Every name the expression resolves in the Alpine scope (not property names or object keys). */
function scopeNames(node: ExprNode, names: string[] = []): string[] {
  const visit = (child: ExprNode | undefined) => { if (child) scopeNames(child, names); };
  switch (node.type) {
    case 'Identifier': names.push(node.name); break;
    case 'MemberExpression': visit(node.object); if (node.computed) visit(node.property); break;
    case 'CallExpression': visit(node.callee); node.arguments.forEach(visit); break;
    case 'ObjectExpression': for (const property of node.properties) { if (property.computed) visit(property.key); visit(property.value); } break;
    case 'ArrayExpression': node.elements.forEach(visit); break;
    case 'BinaryExpression': case 'AssignmentExpression': visit(node.left); visit(node.right); break;
    case 'UnaryExpression': case 'UpdateExpression': visit(node.argument); break;
    case 'ConditionalExpression': visit(node.test); visit(node.consequent); visit(node.alternate); break;
    case 'Literal': break;
    default: throw new Error(`unknown node type ${node.type}`);
  }
  return names;
}

/** Every node of the tree, depth first. */
function nodes(node: ExprNode, all: ExprNode[] = []): ExprNode[] {
  all.push(node);
  for (const value of Object.values(node)) {
    for (const child of Array.isArray(value) ? value : [value]) {
      if (child && typeof child === 'object' && typeof child.type === 'string') nodes(child, all);
    }
  }
  return all;
}

/** Names the CSP evaluator refuses: a variable, a dotted property or a literal computed property in BLOCKED_NAMES. */
function blockedNames(tree: ExprNode): string[] {
  // A dotted property is also an Identifier node of the tree, so the names are reported once each.
  return [...new Set(nodes(tree).flatMap(node => {
    if (node.type === 'Identifier') return [node.name];
    if (node.type !== 'MemberExpression') return [];
    if (!node.computed) return [node.property.name];
    return node.property.type === 'Literal' ? [String(node.property.value)] : [];
  }))].filter(name => BLOCKED_NAMES.has(name));
}

/**
 * Writes the CSP build refuses because the target may be a DOM object: through a magic (`$el.value = x`,
 * `$refs.input.checked = true`) or into the result of a call (`$el.closest('div').hidden = true`).
 */
function domWrites(node: ExprNode, found: string[] = []): string[] {
  if ((node.type === 'AssignmentExpression' && node.left.type === 'MemberExpression') || (node.type === 'UpdateExpression' && node.argument.type === 'MemberExpression')) {
    const target = node.type === 'AssignmentExpression' ? node.left : node.argument;
    let object = target.object;
    while (object.type === 'MemberExpression' && object.object.type !== 'CallExpression') object = object.object;
    if (object.type === 'MemberExpression' || object.type === 'CallExpression') found.push('the result of a call');
    else if (object.type === 'Identifier' && object.name.startsWith('$')) found.push(object.name);
  }
  for (const value of Object.values(node)) {
    for (const child of Array.isArray(value) ? value : [value]) {
      if (child && typeof child === 'object' && typeof child.type === 'string') domWrites(child, found);
    }
  }
  return found;
}

/** `(item, index) in items` → the loop names and the items expression (Alpine's own split of an x-for value). */
function splitFor(value: string): { names: string[]; items: string } {
  const match = /^\s*\(?\s*([\s\S]*?)\s*\)?\s+(?:in|of)\s+([\s\S]*)$/.exec(value);
  if (!match) throw new Error('not an x-for expression');
  return { names: match[1].split(',').map(name => name.trim()).filter(Boolean), items: match[2] };
}

/**
 * A member read the handler can return as its value: the whole expression, a branch of `?:`, or the right operand of
 * `&&` or `||` (`isManualSyncing || $el.close`). When it is a method the evaluator returns it bound to the scope and
 * Alpine calls it. The left operand is not reported: it is returned only as a condition's value, which in a handler
 * is a read such as `$event.cancelable` or `$el.open`, and a method there would also be the wrong condition.
 */
function returnsMemberReference(node: ExprNode): boolean {
  if (node.type === 'MemberExpression') return true;
  if (node.type === 'ConditionalExpression') return returnsMemberReference(node.consequent) || returnsMemberReference(node.alternate);
  if (node.type === 'BinaryExpression' && (node.operator === '&&' || node.operator === '||')) return returnsMemberReference(node.right);
  return false;
}

/** Members Alpine calls on each component's own object, never through the merged scope. */
const LIFECYCLE = new Set(['init', 'destroy']);

interface CheckResult {
  problems: string[];
  checked: number;
  /** How many expressions of each directive kind were checked. */
  kinds: Record<DirectiveKind, number>;
  components: Set<string>;
}

/**
 * Checks every Alpine expression of `markup` against the CSP build: it must parse, every name it uses must exist in
 * its scope (the x-data components above it, the x-for names, the magics), x-data may only name registered
 * components, an x-on handler must not return a bare method reference (the CSP build binds it to the scope, not to
 * its object), nothing may write to a DOM object (through a magic or a call result) or use a name the evaluator
 * refuses, and :style must not be a string (Alpine applies strings with setAttribute, which style-src blocks).
 */
function checkMarkup(markup: string, components: Record<string, (...args: unknown[]) => object>): CheckResult {
  const problems: string[] = [];
  const used = new Set<string>();
  let checked = 0;
  const kinds: Record<DirectiveKind, number> = { data: 0, for: 0, model: 0, on: 0, expression: 0 };
  const lineStarts = [0];
  for (let i = 0; i < markup.length; i++) if (markup[i] === '\n') lineStarts.push(i + 1);
  const lineOf = (index: number) => {
    let low = 0, high = lineStarts.length - 1;
    while (low < high) { const mid = (low + high + 1) >> 1; if (lineStarts[mid] <= index) low = mid; else high = mid - 1; }
    return low + 1;
  };

  // One frame per open element: the names its subtree adds to the scope.
  const frames: Array<Set<string>> = [];
  const inScope = (name: string, frameList: Array<Set<string>>, extra: string[]) =>
    MAGICS.has(name) || extra.includes(name) || frameList.some(frame => frame.has(name));

  const parser = new HtmlParser({
    onopentag(_tag, attrs) {
      const line = lineOf(parser.startIndex);
      const outer = [...frames];
      const own = new Set<string>();
      const inner = [...outer, own];
      const report = (attribute: string, message: string) =>
        problems.push(`line ${line} ${attribute}="${attrs[attribute].replace(/\s+/g, ' ').trim()}": ${message}`);

      /** Parses `expression`, checks its names against `scope`; returns the tree or null after a report. */
      const check = (attribute: string, expression: string, scope: Array<Set<string>>, extra: string[] = []) => {
        checked++;
        let tree: ExprNode;
        try {
          tree = parse(expression);
        } catch (error) {
          report(attribute, (error as Error).message);
          return null;
        }
        const unknown = [...new Set(scopeNames(tree).filter(name => !inScope(name, scope, extra)))];
        if (unknown.length) report(attribute, `not in the Alpine scope: ${unknown.join(', ')}`);
        const writes = domWrites(tree);
        if (writes.length) report(attribute, `writes to a DOM object through ${writes.join(', ')}`);
        const blocked = blockedNames(tree);
        if (blocked.length) report(attribute, `the CSP build refuses the name ${blocked.join(', ')}`);
        return tree;
      };

      // Each attribute's kind, once; a directive the CSP build lacks is reported and skipped.
      const directives: Array<[string, string, DirectiveKind]> = [];
      for (const [attribute, value] of Object.entries(attrs)) {
        try {
          const kind = directiveKind(attribute);
          if (kind !== null && kind !== 'skip') directives.push([attribute, value, kind]);
        } catch (error) {
          report(attribute, (error as Error).message);
        }
      }

      // x-data and the x-for items run in the outer scope; the names they define apply to the element itself (and,
      // for x-for, to the template's content and its :key).
      for (const [attribute, value, kind] of directives) {
        if (kind === 'data') {
          const tree = check(attribute, value, outer, Object.keys(components));
          if (!tree) continue;
          const named = tree.type === 'Identifier' ? tree : tree.type === 'CallExpression' && tree.callee.type === 'Identifier' ? tree.callee : null;
          if (!named || !components[named.name]) {
            report(attribute, 'x-data must name a component registered with Alpine.data');
            continue;
          }
          used.add(named.name);
          for (const key of Object.keys(components[named.name](...(SAMPLE_ARGUMENTS[named.name] ?? [])))) {
            // A nested component's member hides the enclosing one of the same name, also for the `this` of a method
            // called from inside it (choose(selectJiraProject, p) runs selectJiraProject against the merged scope).
            if (!LIFECYCLE.has(key) && outer.some(frame => frame.has(key))) report(attribute, `${named.name}.${key} hides a member of an enclosing scope`);
            own.add(key);
          }
        } else if (kind === 'for') {
          let loop: ReturnType<typeof splitFor>;
          try {
            loop = splitFor(value);
          } catch (error) {
            report(attribute, (error as Error).message);
            continue;
          }
          check(attribute, loop.items, outer);
          loop.names.forEach(name => own.add(name));
        }
      }

      for (const [attribute, value, kind] of directives) {
        if (kind === 'data' || kind === 'for') {
          kinds[kind]++;
        } else if (kind === 'expression') {
          kinds.expression++;
          const tree = check(attribute, value, inner);
          // A string is applied with setAttribute('style'), which style-src 'self' blocks; an object goes through CSSOM.
          // A name or call (`tipStyle`) is not decided here: the suite of that member checks it returns an object.
          if (tree && (attribute === ':style' || attribute === 'x-bind:style') && ['Literal', 'BinaryExpression', 'ConditionalExpression'].includes(tree.type)) report(attribute, 'bind :style as an object: a string style is blocked by the Content Security Policy');
          // x-modelable writes back like x-model.
          if (attribute === 'x-modelable') check(attribute, `${value} = __placeholder`, inner, ['__placeholder']);
        } else if (kind === 'model') {
          kinds.model++;
          check(attribute, value, inner);
          // Alpine writes the model back through `<expression> = __placeholder`.
          check(attribute, `${value} = __placeholder`, inner, ['__placeholder']);
        } else if (kind === 'on' && value !== '') {
          // An empty handler (`@click.stop=""`) only applies its modifiers; Alpine evaluates nothing (any other
          // value, even blank, is parsed).
          kinds.on++;
          const tree = check(attribute, value, inner, ['$event']);
          if (tree && returnsMemberReference(tree)) report(attribute, 'call the method: the CSP build binds a bare method reference to the Alpine scope, not to its object');
        }
      }
      frames.push(own);
    },
    onclosetag() {
      frames.pop();
    },
  }, { lowerCaseAttributeNames: true, recognizeSelfClosing: true });
  parser.write(markup);
  parser.end();
  assert.equal(frames.length, 0, 'the HTML tag stack stays balanced');
  // The getter and the setter of an x-model report the same names once.
  return { problems: [...new Set(problems)], checked, kinds, components: used };
}

test('the vendored Alpine.js is the unmodified CSP build of the installed @alpinejs/csp', () => {
  const vendored = readFileSync('public/vendor/alpinejs/alpine.min.js');
  const installed = readFileSync(require.resolve('@alpinejs/csp/dist/cdn.min.js'));
  assert.ok(vendored.equals(installed), 'public/vendor/alpinejs/alpine.min.js is @alpinejs/csp/dist/cdn.min.js');

  const pinned = JSON.parse(readFileSync('package.json', 'utf8')).devDependencies['@alpinejs/csp'];
  assert.equal(pinned, CSP_VERSION, 'package.json pins the exact @alpinejs/csp version');
  const sha256 = createHash('sha256').update(vendored).digest('hex');
  const readme = readFileSync('public/vendor/README.md', 'utf8');
  assert.match(readme, new RegExp(`\\| \`alpinejs/alpine\\.min\\.js\` \\(\`dist/cdn\\.min\\.js\`\\) \\| \`@alpinejs/csp\` \\| ${CSP_VERSION.replaceAll('.', '\\.')} \\| .* \\| \`${sha256}\` \\|`));
});

test('every Alpine expression of the dashboard parses with the CSP build and resolves in its scope', () => {
  const components = registeredComponents();
  assert.deepEqual(Object.keys(components).sort(), ['lineChart', 'searchSelect', 'syncApp']);
  const { problems, checked, kinds, components: used } = checkMarkup(dashboardHtml, components);
  assert.deepEqual(problems, []);
  assert.ok(checked > 2200, `checked ${checked} expressions`);
  // Every kind of directive is reached, so a classification slip cannot silently drop one of them.
  for (const [kind, minimum] of Object.entries({ data: 8, for: 120, model: 120, on: 300, expression: 1500 })) {
    assert.ok(kinds[kind as DirectiveKind] >= minimum, `${kinds[kind as DirectiveKind]} ${kind} directives checked`);
  }
  assert.deepEqual([...used].sort(), ['lineChart', 'searchSelect', 'syncApp'], 'every registered component is used');
});

test('the CSP expression check reports what the CSP build rejects', () => {
  const components = {
    app: () => ({ items: [], save() {}, open: false, value: '' }),
    picker: () => ({ value: 1, init() {} }),
  };
  const markup = `<div x-data="app">
    <p x-text="items?.length"></p>
    <p x-show="items.some(i => i)"></p>
    <button @click="save(); open = false"></button>
    <p x-text="\`\${value}\`"></p>
    <p x-text="Math.max(1, items.length)"></p>
    <p x-text="JSON.stringify(items)"></p>
    <input @input="$el.value = ''">
    <button @click="$refs.dialog.close"></button>
    <template x-for="(item, i) in items" :key="i"><b x-text="item + i + missing"></b></template>
    <b x-text="item"></b>
    <p x-html="value"></p>
    <p x-trap="open"></p>
    <i x-model="value" @click.stop="" x-transition:enter="a b" x-ref="r"></i>
    <section x-data="{ open: false }"></section>
    <section x-data="other()"></section>
    <p @click="value = $event.target.value" x-text="$event"></p>
    <button @click="$el.setAttribute('aria-expanded', 'true')" X-TEXT="items?.length"></button>
    <button @click="$el.closest('div').hidden = true" :style="'width:' + value + '%'"></button>
    <i x-modelable="save()" @click.stop=" " :style="{ width: value + '%' }"></i>
    <button @click="open ? $refs.dialog.close : save()" @keydown.enter="$event.cancelable && save()"></button>
    <dialog @click.self="open || $el.close" @close="$el.open || save()"></dialog>
    <div x-data="picker"><b x-text="value"></b></div>
  </div>`;
  const { problems, checked } = checkMarkup(markup, components);
  const lines = problems.map(problem => problem.replace(/^line (\d+) .*?": /, '$1 '));
  assert.deepEqual(lines, [
    '2 the CSP parser rejects it: Unexpected token: PUNCTUATION "."',
    '3 the CSP parser rejects it: Unexpected token: OPERATOR ">"',
    '4 the CSP parser rejects it: Unexpected token: open',
    '5 the CSP parser rejects it: Unexpected token: OPERATOR "`"',
    '6 not in the Alpine scope: Math',
    '7 not in the Alpine scope: JSON',
    '8 writes to a DOM object through $el',
    '9 call the method: the CSP build binds a bare method reference to the Alpine scope, not to its object',
    '10 not in the Alpine scope: missing',
    '11 not in the Alpine scope: item',
    '12 the directive x-html is not available in the dashboard\'s Alpine CSP build',
    '13 the directive x-trap is not available in the dashboard\'s Alpine CSP build',
    '15 x-data must name a component registered with Alpine.data',
    '16 not in the Alpine scope: other',
    '16 x-data must name a component registered with Alpine.data',
    '17 not in the Alpine scope: $event',
    '18 the CSP build refuses the name setAttribute',
    '18 the CSP parser rejects it: Unexpected token: PUNCTUATION "."',
    '19 writes to a DOM object through the result of a call',
    '19 bind :style as an object: a string style is blocked by the Content Security Policy',
    '20 the CSP parser rejects it: Invalid assignment target',
    '20 the CSP parser rejects it: Empty expression',
    '21 call the method: the CSP build binds a bare method reference to the Alpine scope, not to its object',
    '22 call the method: the CSP build binds a bare method reference to the Alpine scope, not to its object',
    '23 picker.value hides a member of an enclosing scope',
  ]);
  assert.equal(checked, 33, "the empty x-on handler and the non-expression directives are skipped");
});

/**
 * Alpine's merged scope (mergeProxies in alpinejs/src/scope.js): a name is read from the first object that has it,
 * a write goes to the first object that has the key (an accessor's setter runs with the merged scope as `this`), and
 * methods run with the merged scope as `this`.
 */
function mergedScope(objects: object[]): Record<string, unknown> {
  const owner = (name: PropertyKey) => objects.find(object => Reflect.has(object, name));
  return new Proxy({}, {
    has: (_target, name) => objects.some(object => Reflect.has(object, name)),
    get: (_target, name, receiver) => { const object = owner(name); return object ? Reflect.get(object, name, receiver) : undefined; },
    set: (_target, name, value, receiver) => {
      const target = owner(name) ?? objects[objects.length - 1];
      const descriptor = Object.getOwnPropertyDescriptor(target, name);
      if (descriptor?.set && descriptor.get) { descriptor.set.call(receiver, value); return true; }
      return Reflect.set(target, name, value);
    },
  });
}

test('a dropdown choice runs the dashboard method through the CSP evaluator, with the dashboard state as this', () => {
  const components = registeredComponents();
  const app = components.syncApp() as Record<string, any>;
  const select = components.searchSelect() as Record<string, any>;
  const loads: string[] = [];
  app.loadJiraCreateMeta = async () => { loads.push(app.wizardForm.jiraIssueType); };
  const run = (expression: string, loop: object) => {
    // As in Alpine: the x-for names, then the searchSelect component, then the dashboard object.
    const scope = mergedScope([loop, select, app]);
    // Alpine calls a handler that evaluates to a function; these are calls, so the value is their result.
    return csp.generateRuntimeFunction(expression)({ scope, forceBindingRootScopeToFunctions: true });
  };

  select.open = true;
  run('choose(selectJiraIssueType, t)', { t: { name: 'Bug' } });
  assert.equal(app.wizardForm.jiraIssueType, 'Bug', 'the dashboard method wrote the dashboard form');
  assert.deepEqual(loads, ['Bug'], 'and called another dashboard method through this');
  assert.equal(select.open, false, 'the choice closed the dropdown');
  assert.equal(Object.hasOwn(select, 'jiraIssueType'), false, 'nothing was written to the dropdown');

  select.open = true;
  const row = { jiraField: '' };
  run("assign(row, 'jiraField', f.id)", { row, f: { id: 'summary' } });
  assert.deepEqual([row.jiraField, select.open], ['summary', false]);
});
