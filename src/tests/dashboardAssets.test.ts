import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { Parser } from 'htmlparser2';
import { builtAsset } from './helpers/dashboardHarness.js';

const PAGES = ['public/index.html', 'public/login.html'];

/** The <script> and stylesheet <link> elements of a page's <head>, in document order. */
function headElements(page: string) {
  const elements: Array<{ name: string; attrs: Record<string, string> }> = [];
  let inHead = false;
  const parser = new Parser({
    onopentag(name, attrs) {
      if (name === 'head') inHead = true;
      if (inHead && (name === 'script' || (name === 'link' && attrs.rel === 'stylesheet'))) elements.push({ name, attrs });
    },
    onclosetag(name) {
      if (name === 'head') inHead = false;
    },
  });
  parser.write(readFileSync(page, 'utf8'));
  parser.end();
  return elements;
}

test('both pages load the theme script first in <head>, blocking, before any stylesheet', () => {
  for (const page of PAGES) {
    const [first] = headElements(page);
    assert.equal(first?.name, 'script', page);
    assert.deepEqual(first.attrs, { src: '/assets/theme.js' }, `${page}: a plain blocking script (no defer, async or type)`);
  }
});

/** The classes of a page's <html> element as served. */
function htmlClasses(page: string): string[] {
  const match = /<html\b[^>]*\sclass="([^"]*)"/.exec(readFileSync(page, 'utf8'));
  return match ? match[1].split(/\s+/).filter(Boolean) : [];
}

/** Runs the shipped theme.js against a fake document; returns the root classes and the color-scheme meta. */
function applyTheme(options: { saved?: string | null; storageThrows?: boolean; prefersLight: boolean; initial?: string[] }) {
  const classes = new Set(options.initial ?? ['dark']);
  const meta = { content: 'light dark' };
  const context = vm.createContext({
    localStorage: { getItem: () => { if (options.storageThrows) throw new Error('blocked'); return options.saved ?? null; } },
    window: { matchMedia: (query: string) => ({ matches: query === '(prefers-color-scheme: light)' && options.prefersLight }) },
    document: {
      documentElement: { classList: { add: (name: string) => classes.add(name), remove: (...names: string[]) => names.forEach(n => classes.delete(n)) } },
      querySelector: (selector: string) => (selector === 'meta[name="color-scheme"]' ? meta : null),
    },
  });
  vm.runInContext(builtAsset('theme'), context);
  return { classes: [...classes], meta: meta.content };
}

test('theme.js applies the saved theme, else the system preference', () => {
  assert.deepEqual(applyTheme({ saved: 'light', prefersLight: false }), { classes: ['light'], meta: 'light' });
  assert.deepEqual(applyTheme({ saved: 'dark', prefersLight: true }), { classes: ['dark'], meta: 'dark' });
  assert.deepEqual(applyTheme({ saved: null, prefersLight: true }), { classes: ['light'], meta: 'light dark' });
  assert.deepEqual(applyTheme({ saved: null, prefersLight: false }), { classes: ['dark'], meta: 'light dark' });
  assert.deepEqual(applyTheme({ storageThrows: true, prefersLight: true }), { classes: ['light'], meta: 'light dark' });
});

test('the login page has no inline script and loads login.js at the end of <body>', () => {
  const html = readFileSync('public/login.html', 'utf8');
  const scripts = [...html.matchAll(/<script\b([^>]*)>/g)].map(m => m[1].trim());
  assert.deepEqual(scripts, ['src="/assets/theme.js"', 'src="/assets/login.js"']);
  assert.match(html, /<script src="\/assets\/login\.js"><\/script>\s*<\/body>/);
});

/** A minimal element: attributes, listeners, children and the properties login.js uses. */
function element(id = '') {
  const attrs: Record<string, string> = {};
  const listeners: Record<string, (event: any) => unknown> = {};
  let text = '';
  return {
    id, hidden: true, className: '', type: 'password', value: '', disabled: false, focused: 0,
    children: [] as any[], attrs, listeners,
    // Like the DOM, setting textContent replaces the children.
    get textContent() { return text; },
    set textContent(value: string) { text = value; this.children = []; },
    setAttribute(name: string, value: string) { attrs[name] = value; },
    getAttribute(name: string) { return name in attrs ? attrs[name] : null; },
    removeAttribute(name: string) { delete attrs[name]; },
    addEventListener(type: string, fn: (event: any) => unknown) { listeners[type] = fn; },
    appendChild(child: any) { this.children.push(child); },
    focus() { this.focused++; },
    select() {},
  };
}

/** Loads the shipped login.js against a fake page; `reply` answers POST /api/login. */
function loginPage(search: string, reply?: { ok: boolean; status: number; retryAfter?: string; body?: unknown }) {
  const ids = ['login-form', 'token', 'toggle-token', 'toggle-token-icon', 'submit-btn', 'submit-label', 'login-error', 'expired-banner', 'theme-toggle', 'theme-icon'];
  const el = Object.fromEntries(ids.map(id => [id, element(id)]));
  const fetches: Array<{ url: string; init: any }> = [];
  const redirects: string[] = [];
  const intervals: Array<() => void> = [];
  const classes = new Set(htmlClasses('public/login.html'));
  const context = vm.createContext({
    document: {
      getElementById: (id: string) => el[id],
      createElement: () => element(),
      querySelector: () => null,
      documentElement: { classList: { contains: (c: string) => classes.has(c), add: (c: string) => classes.add(c), remove: (...c: string[]) => c.forEach(x => classes.delete(x)) } },
    },
    window: { location: { search, replace: (url: string) => redirects.push(url) } },
    localStorage: { setItem: () => {} },
    URLSearchParams,
    setInterval: (fn: () => void) => { intervals.push(fn); return intervals.length; },
    clearInterval: () => {},
    fetch: async (url: string, init: any) => {
      fetches.push({ url, init });
      if (!reply) throw new Error('offline');
      return { ok: reply.ok, status: reply.status, headers: { get: (name: string) => (name === 'retry-after' ? reply.retryAfter ?? null : null) }, json: async () => reply.body ?? {} };
    },
  });
  vm.runInContext(builtAsset('login'), context);
  const errorText = () => (el['login-error'].hidden ? '' : el['login-error'].children.map((c: any) => c.textContent).join(''));
  const submit = async (token: string) => {
    el.token.value = token;
    await el['login-form'].listeners.submit({ preventDefault() {} });
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  };
  return { el, fetches, redirects, intervals, classes, errorText, submit };
}

test('login.js signs in with the token and replaces the location with the dashboard', async () => {
  const page = loginPage('', { ok: true, status: 200 });
  await page.submit('  secret  ');
  assert.equal(page.fetches.length, 1);
  assert.equal(page.fetches[0].url, '/api/login');
  assert.deepEqual({ ...page.fetches[0].init, headers: { ...page.fetches[0].init.headers } }, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', redirect: 'error', body: '{"token":"secret"}',
  });
  assert.deepEqual(page.redirects, ['/']);
});

test('login.js explains an empty token, a rejected token, a server error and an unreachable server', async () => {
  const empty = loginPage('', { ok: true, status: 200 });
  await empty.submit('   ');
  assert.equal(empty.fetches.length, 0);
  assert.equal(empty.errorText(), 'Enter the management API token.');
  assert.equal(empty.el.token.attrs['aria-invalid'], 'true');

  const rejected = loginPage('', { ok: false, status: 401 });
  await rejected.submit('wrong');
  assert.equal(rejected.errorText(), 'Invalid management token. Check the value and try again.');
  assert.equal(rejected.el['submit-btn'].disabled, false);
  assert.equal(rejected.el['submit-label'].textContent, 'Sign in');

  const failed = loginPage('', { ok: false, status: 500, body: { error: 'Database not responding' } });
  await failed.submit('token');
  assert.equal(failed.errorText(), 'Database not responding');

  const offline = loginPage('');
  await offline.submit('token');
  assert.equal(offline.errorText(), 'Unable to reach the sync server. Try again.');
});

test('login.js counts down a 429 lockout and then enables the button again', async () => {
  const page = loginPage('', { ok: false, status: 429, retryAfter: '2' });
  await page.submit('token');
  assert.equal(page.errorText(), 'Too many failed attempts. Try again in 2s.');
  assert.equal(page.el['submit-btn'].disabled, true);
  await page.submit('token');
  assert.equal(page.fetches.length, 1, 'no request during the lockout');
  page.intervals[0]();
  assert.equal(page.errorText(), 'Too many failed attempts. Try again in 1s.');
  page.intervals[0]();
  assert.equal(page.errorText(), '');
  assert.equal(page.el['submit-btn'].disabled, false);
});

test('login.js shows the expired banner, toggles the token and the theme', () => {
  const page = loginPage('?expired=1');
  assert.equal(page.el['expired-banner'].hidden, false);
  assert.equal(loginPage('').el['expired-banner'].hidden, true);

  assert.equal(page.el['theme-icon'].className, 'icon-sun');
  page.el['theme-toggle'].listeners.click({});
  assert.deepEqual([...page.classes].sort(), ['light', 'login-page']);
  assert.equal(page.el['theme-icon'].className, 'icon-moon');
  assert.equal(page.el['theme-toggle'].attrs['aria-label'], 'Switch to dark theme');

  page.el['toggle-token'].listeners.click({});
  assert.equal(page.el.token.type, 'text');
  assert.equal(page.el['toggle-token'].attrs['aria-pressed'], 'true');
  assert.equal(page.el['toggle-token-icon'].className, 'icon-eye-off');
});

test('the dashboard has no inline script and loads dashboard.js as a classic script after the deferred Alpine script', () => {
  const html = readFileSync('public/index.html', 'utf8');
  const scripts = [...html.matchAll(/<script\b([^>]*)>/g)].map(m => m[1].trim());
  assert.deepEqual(scripts, [
    'src="/assets/theme.js"',
    'defer src="/vendor/alpinejs/alpine.min.js"',
    'src="/assets/dashboard.js"',
  ]);
  // A classic script at the end of <body> runs during parsing, before deferred scripts: its alpine:init listener is
  // registered when Alpine starts.
  assert.match(html, /<script src="\/assets\/dashboard\.js"><\/script>\s*<\/body>/);
});

test('Tailwind keeps the classes that only appear in the dashboard code', () => {
  const css = readFileSync('public/tailwind.css', 'utf8');
  for (const name of ['text-indigo-400', 'bg-slate-500']) {
    assert.ok(builtAsset('dashboard').includes(name), `${name} is used by the dashboard code`);
    assert.ok(css.includes(`.${name}`), `${name} is in public/tailwind.css`);
  }
});

test('no page needs inline script: no inline handlers or javascript: URLs', () => {
  for (const page of PAGES) {
    const handlers: string[] = [];
    const parser = new Parser({
      onopentag(name, attrs) {
        for (const [attr, value] of Object.entries(attrs)) {
          if (/^on[a-z]+$/.test(attr)) handlers.push(`<${name} ${attr}>`);
          if (/^\s*javascript:/i.test(value)) handlers.push(`<${name} ${attr}="${value}">`);
        }
      },    });
    parser.write(readFileSync(page, 'utf8'));
    parser.end();
    assert.deepEqual(handlers, [], page);
    const inline = [...readFileSync(page, 'utf8').matchAll(/<script(?![^>]*\ssrc=)[^>]*>/g)].map(m => m[0]);
    assert.deepEqual(inline, [], `${page}: every <script> has a src`);
  }
});

test('no page needs inline style: no <style> element and no style attribute (style-src is self only)', () => {
  for (const page of PAGES) {
    const found: string[] = [];
    const parser = new Parser({
      onopentag(name, attrs) {
        if (name === 'style') found.push('<style>');
        if ('style' in attrs) found.push(`<${name} style="${attrs.style}">`);
      },
    });
    parser.write(readFileSync(page, 'utf8'));
    parser.end();
    assert.deepEqual(found, [], page);
  }
  // The page rules moved to the stylesheet both pages load.
  assert.match(readFileSync('public/tailwind.input.css', 'utf8'), /\[x-cloak\] \{ display: none !important; \}/);
});

test('the login page is marked login-page, and theme.js and its theme toggle keep the mark', () => {
  // The page rules of public/tailwind.input.css that belong to the dashboard only skip :root.login-page.
  assert.deepEqual(htmlClasses('public/login.html'), ['dark', 'login-page']);
  assert.ok(!htmlClasses('public/index.html').includes('login-page'), 'the dashboard gets the dashboard-only rules');
  for (const saved of ['light', 'dark', null]) {
    const { classes } = applyTheme({ saved, prefersLight: true, initial: htmlClasses('public/login.html') });
    assert.ok(classes.includes('login-page'), `theme.js with ${saved} keeps login-page`);
  }
  const page = loginPage('');
  page.el['theme-toggle'].listeners.click({});
  page.el['theme-toggle'].listeners.click({});
  assert.deepEqual([...page.classes].sort(), ['dark', 'login-page'], 'two toggles keep login-page');
});

test('the page rules of the stylesheet come after every utility, as the inline <style> blocks did', () => {
  const input = readFileSync('public/tailwind.input.css', 'utf8');
  const variants = input.indexOf('@tailwind variants;');
  assert.ok(variants > input.indexOf('@tailwind utilities;'), 'variants are emitted explicitly, after the utilities');
  assert.ok(input.indexOf('[x-cloak] { display: none !important; }') > variants, 'the page rules follow @tailwind variants');
  // In the built file, no utility or variant (an escaped `\:` class such as .md\:hidden) follows the page rules.
  const css = readFileSync('public/tailwind.css', 'utf8');
  const pageRules = css.indexOf('[x-cloak]{display:none!important}');
  assert.ok(pageRules > 0, 'public/tailwind.css carries the page rules');
  const variantRules = [...css.matchAll(/\.[\w-]+\\:/g)].map(m => m.index);
  assert.ok(variantRules.length > 50, 'the built file has variant utilities');
  assert.ok(Math.max(...variantRules) < pageRules, 'every variant utility comes before the page rules');
  assert.ok(css.indexOf('.login-page') > pageRules, 'the dashboard-only scoping is in the built file');
});

test('every vendored package directory includes a non-empty license file', () => {
  const vendorRoot = 'public/vendor';
  const dirs = readdirSync(vendorRoot, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort();
  assert.ok(dirs.length > 0, 'public/vendor contains vendored packages');
  for (const dir of dirs) {
    const candidates = ['LICENSE', 'LICENSE.txt', 'LICENSE.md', 'OFL.txt'].map(name => path.join(vendorRoot, dir, name));
    const found = candidates.find(file => existsSync(file));
    assert.ok(found, `${vendorRoot}/${dir} is missing a license file`);
    assert.ok(readFileSync(found, 'utf8').trim().length > 100, `${found} must contain the license text`);
  }
});
