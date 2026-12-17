import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import { chromium, type Browser, type BrowserContext, type Locator, type Page, type Request, type Route } from 'playwright-core';

/**
 * The dashboard smoke suite's harness: the real server in a child process, and a Chrome page whose console, CSP
 * violations, HTTP errors and non-GET requests are watched for the whole run. Not a test file.
 */

// Globals of the functions that run in the page (init script, page.evaluate). Declared for this module only: the
// server's tsconfig has no DOM library, and adding one would give the server code browser globals.
declare const window: any, document: any, MutationObserver: any, requestAnimationFrame: any;

const here = path.dirname(fileURLToPath(import.meta.url));
const compiled = path.basename(path.dirname(path.dirname(here))) === 'dist';
const entry = path.resolve(here, '..', '..', compiled ? 'server.js' : 'server.ts');
const nodeArgs = compiled ? [] : ['--import', import.meta.resolve('tsx')];

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/** The server entry point in an empty temporary directory with an explicit environment (no `.env`, no caller tokens). */
export class ServerProcess {
  output = '';
  private constructor(readonly child: ChildProcess, readonly dir: string, readonly base: string) {
    const onData = (chunk: Buffer) => { this.output += chunk.toString(); };
    child.stdout!.on('data', onData);
    child.stderr!.on('data', onData);
  }

  /**
   * Starts the server over `dbFile` (copied into its own directory) and waits until it listens. A server that exits
   * or does not listen within 20 s is killed and its directory removed before the error is thrown.
   */
  static async start(dbFile: string, extraEnv: Record<string, string>): Promise<ServerProcess> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-smoke-server-'));
    fs.copyFileSync(dbFile, path.join(dir, 'sync.db'));
    const port = await freePort();
    const env = { PATH: process.env.PATH ?? '', NODE_ENV: 'production', LOG_LEVEL: 'warn', HOST: '127.0.0.1', PORT: String(port),
      DB_PATH: path.join(dir, 'sync.db'), ...extraEnv };
    const child = spawn(process.execPath, [...nodeArgs, entry], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const server = new ServerProcess(child, dir, `http://127.0.0.1:${port}`);
    const deadline = Date.now() + 20_000;
    try {
      for (;;) {
        if (child.exitCode !== null || child.signalCode !== null) throw new Error(`server exited before listening:\n${server.output}`);
        if (Date.now() > deadline) throw new Error(`server did not listen within 20 s:\n${server.output}`);
        try { if ((await fetch(server.base + '/api/health')).ok) return server; } catch (_e) { /* not listening yet */ }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    } catch (error) {
      await server.dispose();
      throw error;
    }
  }

  async dispose(): Promise<void> {
    if (this.child.exitCode === null && this.child.signalCode === null) {
      const exited = new Promise(resolve => this.child.once('exit', resolve));
      this.child.kill('SIGKILL');
      await exited;
    }
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

/** A request of the dashboard to its own origin, in the order sent. `load` counts the page's document loads. */
export interface LoggedRequest { load: number; method: string; path: string; at: number }

/** An HTTP error a step expects: the response does not count as a problem, nor does Chrome's console line about it. */
export interface ExpectedError { method: string; path: RegExp; status: number }

/**
 * One Chrome page on the dashboard. For the whole run it records as problems: console errors and warnings, uncaught
 * page errors, Content Security Policy violations, native dialogs, HTTP errors no step expects, and every non-GET
 * request sent outside `userAction` (aborted before it leaves the browser). `step` fails a subtest on any of them.
 */
export class SmokePage {
  readonly problems: string[] = [];
  readonly requests: LoggedRequest[] = [];
  /** Non-GET requests a user action let through, as `METHOD /path`. */
  readonly writes: string[] = [];
  loads = 0;
  private allowedWrites: RegExp[] = [];
  private expectedErrors: ExpectedError[] = [];
  private readonly inflight = new Set<Request>();
  private lastActivity = Date.now();

  private constructor(readonly browser: Browser, readonly context: BrowserContext, readonly page: Page, readonly base: string) {}

  static async open(base: string, options: { colorScheme: 'light' | 'dark' }): Promise<SmokePage> {
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US', timezoneId: 'UTC',
        colorScheme: options.colorScheme, reducedMotion: 'reduce', serviceWorkers: 'block' });
      context.setDefaultTimeout(8_000);
      const page = await context.newPage();
      const smoke = new SmokePage(browser, context, page, base);
      await smoke.watch();
      return smoke;
    } catch (error) {
      await browser.close().catch(() => {});
      throw error;
    }
  }

  private async watch(): Promise<void> {
    const { context, page } = this;
    await context.exposeBinding('__smokeCspViolation', (_source, v: Record<string, unknown>) => {
      this.problems.push(`CSP violation: ${v.directive} blocked ${v.blocked || '(inline)'} in ${v.source}:${v.line} ${v.sample || ''}`.trim());
    });
    await context.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', (e: any) => {
        void window.__smokeCspViolation({
          directive: e.effectiveDirective, blocked: e.blockedURI, source: e.sourceFile, line: e.lineNumber, sample: e.sample });
      });
      // The theme classes of <html> when <body> is parsed: anything painted before that has no content.
      new MutationObserver((records: any[], observer: any) => {
        for (const record of records) for (const node of record.addedNodes) {
          if (node.nodeName !== 'BODY') continue;
          window.__smokeThemeAtBody = document.documentElement.className;
          observer.disconnect();
        }
      }).observe(document, { childList: true, subtree: true });
    });
    await context.route('**/*', route => this.guard(route));
    page.on('request', request => {
      this.inflight.add(request);
      this.lastActivity = Date.now();
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) this.loads++;
      const url = new URL(request.url());
      if (url.origin === this.base && url.pathname.startsWith('/api/')) {
        this.requests.push({ load: this.loads, method: request.method(), path: url.pathname + url.search, at: Date.now() });
      }
    });
    const done = (request: Request) => { this.inflight.delete(request); this.lastActivity = Date.now(); };
    page.on('requestfinished', done);
    page.on('requestfailed', done);
    page.on('response', response => {
      // Chrome reports no requestfinished while the page leaves the answer unread, as the rule editor does after a save.
      if (response.request().method() !== 'GET') done(response.request());
      if (response.status() < 400) return;
      const request = response.request();
      if (!this.isExpected(request.method(), new URL(response.url()).pathname, response.status())) {
        this.problems.push(`HTTP ${response.status()} for ${request.method()} ${this.pathOf(response.url())}`);
      }
    });
    page.on('console', message => {
      if (!['error', 'warning', 'assert'].includes(message.type())) return;
      // Chrome reports every HTTP error response as a console error; the response handler judges those.
      if (/^Failed to load resource: the server responded with a status of \d+/.test(message.text())) return;
      this.problems.push(`console ${message.type()}: ${message.text()}`);
    });
    page.on('pageerror', error => this.problems.push(`page error: ${error.message}`));
    page.on('dialog', dialog => {
      this.problems.push(`native ${dialog.type()} dialog: ${dialog.message()}`);
      void dialog.dismiss().catch(() => {});
    });
  }

  private pathOf(url: string): string {
    const parsed = new URL(url);
    return parsed.origin === this.base ? parsed.pathname + parsed.search : url;
  }

  private isExpected(method: string, pathname: string, status: number): boolean {
    return this.expectedErrors.some(e => e.method === method && e.path.test(pathname) && e.status === status);
  }

  private guard(route: Route): Promise<void> {
    const request: Request = route.request();
    const method = request.method();
    if (method === 'GET' || method === 'HEAD') return route.fallback();
    const write = `${method} ${this.pathOf(request.url())}`;
    if (this.allowedWrites.some(pattern => pattern.test(write))) {
      this.writes.push(write);
      return route.fallback();
    }
    this.problems.push(`non-GET request without a user action that sends it: ${write}`);
    return route.abort('blockedbyclient');
  }

  /**
   * Runs a user action that may send the non-GET requests matching `allowed` (tested against `METHOD /path`) and
   * answer with `expectedErrors`; waits for the page to settle before the allowance ends. Returns the writes it sent.
   */
  async userAction(allowed: RegExp[], action: () => Promise<void>, expectedErrors: ExpectedError[] = []): Promise<string[]> {
    const before = this.writes.length;
    this.allowedWrites = allowed;
    this.expectedErrors = expectedErrors;
    try {
      await action();
      await this.settle();
    } finally {
      this.allowedWrites = [];
      this.expectedErrors = [];
    }
    return this.writes.slice(before);
  }

  /** Runs `action` with HTTP errors it expects (no writes allowed). */
  async expecting(expectedErrors: ExpectedError[], action: () => Promise<void>): Promise<void> {
    await this.userAction([], action, expectedErrors);
  }

  /** Waits until no request has been in flight for `quietMs` (at most `maxMs`), then for two animation frames. */
  async settle(maxMs = 5_000, quietMs = 300): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < maxMs) {
      if (this.inflight.size === 0 && Date.now() - Math.max(this.lastActivity, start) >= quietMs) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    await this.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))).catch(() => {});
  }

  /**
   * A subtest that fails on its own error or on any problem recorded since the step before it ended. A dialog it left
   * open is closed afterwards, so the next step starts from the page.
   */
  async step(t: TestContext, name: string, body: () => Promise<void>): Promise<void> {
    await t.test(name, async () => {
      let failure: unknown = null;
      try {
        await body();
        await this.settle();
      } catch (error) {
        failure = error;
      }
      const left = await this.page.evaluate(() => {
        const open: any[] = Array.from(document.querySelectorAll('dialog[open]'));
        open.forEach(d => d.close());
        return open.map(d => String(d.id || 'dialog'));
      }).catch(() => []);
      if (left.length) this.problems.push(`dialogs left open: ${left.join(', ')}`);
      const problems = this.problems.splice(0);
      const report = `${problems.length} problem(s):\n  ${problems.join('\n  ')}`;
      if (failure instanceof Error && problems.length) failure.message += `\n${report}`;
      if (failure) throw failure;
      if (problems.length) throw new Error(report);
    });
  }

  /** The theme class ('light', 'dark', both or none) <html> had when the current page's <body> was parsed. */
  async themeAtBody(): Promise<string> {
    const classes: string[] = String(await this.page.evaluate(() => window.__smokeThemeAtBody ?? '')).split(/\s+/);
    return ['light', 'dark'].filter(name => classes.includes(name)).join(' ');
  }

  /** The API requests of the given document load (`loads` counts them). */
  requestsOfLoad(load: number): LoggedRequest[] {
    return this.requests.filter(r => r.load === load);
  }

  async close(): Promise<void> {
    await this.context.close().catch(() => {});
    await this.browser.close().catch(() => {});
  }
}

/** An accessible name that ignores the icon-font glyphs (private-use characters) icons add to it. */
export function exactName(text: string): RegExp {
  return new RegExp('^[\\s\\uE000-\\uF8FF]*' + text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[\\s\\uE000-\\uF8FF]*$');
}

/** Waits for the dialog to be shown (open and visible). */
export async function expectOpen(dialog: Locator, what: string): Promise<void> {
  await dialog.waitFor({ state: 'visible' }).catch(() => { throw new Error(`${what} did not open`); });
}

/** Waits for the dialog to be hidden. */
export async function expectClosed(dialog: Locator, what: string): Promise<void> {
  await dialog.waitFor({ state: 'hidden' }).catch(() => { throw new Error(`${what} did not close`); });
}
