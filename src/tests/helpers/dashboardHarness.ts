import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { buildSync } from 'esbuild';

// The same esbuild options `npm run build:web` uses (tests run from the repository root).
const { webBuildOptions } = await import(pathToFileURL(path.resolve('scripts/build-web.mjs')).href);

/** The dashboard page (`public/index.html`) as served: the Alpine markup the tests parse. */
export const dashboardHtml = readFileSync('public/index.html', 'utf8');


/**
 * All dashboard source: the markup and the application code. Use it for checks that something is gone
 * everywhere (removed member names, old labels), so they keep seeing the code wherever it lives.
 */
export const dashboardSource = dashboardHtml + '\n' + builtAsset('dashboard');

/**
 * Runs the dashboard application code in `context` and returns a new `syncApp()` object.
 *
 * Its requests go to `context.apiRequest`, looked up on every call, so a stub assigned to the context
 * after this call still applies. Without a stub `context.apiRequest` is the real client of this app, which
 * uses `context.fetch` and `context.window.location`. Later apps loaded into the same context share that
 * default client and its redirect flag; tests of the per-app client call `context.createApiClient()`.
 * Timers and the other browser globals are read from `context` when the code calls them. Confirmations go through
 * `app.askConfirm` (the dashboard's one `<dialog>`); without its `x-ref` element it answers no, so a test that
 * needs a yes, or records the questions, replaces `app.askConfirm` the way it replaces `app.notify`.
 */
export function loadSyncApp(context: vm.Context): any {
  dashboardScript.runInContext(context);
  const client = context.createApiClient();
  context.apiRequest ??= client.request;
  return context.syncApp({
    request: (url: string, options?: unknown) => context.apiRequest(url, options),
    redirectToLogin: (expired: boolean) => client.redirectToLogin(expired),
    get redirecting() { return client.redirecting; },
  });
}

/** Copies a value created in the vm realm into this realm, so `assert.deepEqual` compares content only. */
export const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

/**
 * The shipped `public/assets/<name>.js`. Throws when it is missing or differs from a fresh build of
 * `src/web/<name>.ts`, so a test never runs a stale bundle (for example `npx tsx --test` without a build).
 */
export function builtAsset(name: string): string {
  const file = path.resolve('public/assets', `${name}.js`);
  if (!existsSync(file)) throw new Error(`public/assets/${name}.js is missing: run "npm run build:web"`);
  const shipped = readFileSync(file, 'utf8');
  const fresh = buildSync({ ...webBuildOptions, entryPoints: [`src/web/${name}.ts`], write: false, logLevel: 'silent' }).outputFiles![0].text;
  if (fresh !== shipped) throw new Error(`public/assets/${name}.js is out of date: run "npm run build:web"`);
  return shipped;
}

/**
 * Bundles one module of `src/web` with its imports (as `npm run build:web` would) and runs it in `context`;
 * returns its exports. Tests use this instead of importing `src/web`, which would pull DOM code into the server
 * program.
 */
export function loadWebModule(entry: string, context: vm.Context = vm.createContext({})): any {
  const code = buildSync({ ...webBuildOptions, entryPoints: [entry], globalName: '__webModule', write: false, logLevel: 'silent' }).outputFiles![0].text;
  vm.runInContext(code, context);
  return context.__webModule;
}

const dashboardScript = new vm.Script(builtAsset('dashboard'), { filename: 'public/assets/dashboard.js' });
