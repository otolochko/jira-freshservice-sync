import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AppDatabase } from '../db/database.js';
import { setMaintenancePaused } from '../db/maintenance.js';
import { addFreshConnection, addJiraConnection } from './helpers/connections.js';

const MAINTENANCE_START_ERROR = 'Sync is paused for maintenance; resume it before starting a migration';

/**
 * Starts the real server entry point as a child process. The child runs in an empty temp
 * directory with an explicit minimal environment, so neither a repo `.env` (dotenv reads the cwd) nor the
 * caller's tokens and encryption key can reach it.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const compiled = path.basename(path.dirname(here)) === 'dist';
const entry = path.resolve(here, '..', compiled ? 'server.js' : 'server.ts');
const nodeArgs = compiled ? [] : ['--import', import.meta.resolve('tsx')];

const TIMEOUT = { timeout: 30_000 };
const SECURITY_HEADERS = ['x-content-type-options', 'x-frame-options', 'referrer-policy', 'content-security-policy'];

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

class ServerProcess {
  readonly child: ChildProcess;
  readonly dir: string;
  readonly port: number;
  output = '';
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  private waiters: Array<() => void> = [];

  private constructor(child: ChildProcess, dir: string, port: number) {
    this.child = child; this.dir = dir; this.port = port;
    const onData = (chunk: Buffer) => { this.output += chunk.toString(); for (const wake of this.waiters.splice(0)) wake(); };
    child.stdout!.on('data', onData);
    child.stderr!.on('data', onData);
    this.exited = new Promise(resolve => child.once('exit', (code, signal) => { resolve({ code, signal }); for (const wake of this.waiters.splice(0)) wake(); }));
  }

  static async start(extraEnv: Record<string, string | undefined>, preload?: string): Promise<ServerProcess> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-lifecycle-'));
    const port = await freePort();
    const env: Record<string, string> = { PATH: process.env.PATH ?? '', NODE_ENV: 'production', HOST: '127.0.0.1', PORT: String(port), DB_PATH: path.join(dir, 'sync.db') };
    for (const [key, value] of Object.entries(extraEnv)) if (value !== undefined) env[key] = value;
    const preloadArgs = preload === undefined ? [] : ['--import', `data:text/javascript,${encodeURIComponent(preload)}`];
    const child = spawn(process.execPath, [...nodeArgs, ...preloadArgs, entry], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    return new ServerProcess(child, dir, port);
  }

  /** Resolves when the output matches, rejects if the process exits first or the deadline passes. */
  async waitForOutput(pattern: RegExp, timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!pattern.test(this.output)) {
      if (this.child.exitCode !== null || this.child.signalCode !== null) throw new Error(`server exited before ${pattern}; output:\n${this.output}`);
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`timed out waiting for ${pattern}; output:\n${this.output}`);
      await new Promise<void>(resolve => { this.waiters.push(resolve); setTimeout(resolve, Math.min(remaining, 250)).unref(); });
    }
  }

  async waitUntilListening(): Promise<void> {
    await this.waitForOutput(/Sync server listening at http:\/\/127\.0\.0\.1:\d+/);
  }

  url(pathname: string): string { return `http://127.0.0.1:${this.port}${pathname}`; }

  async dispose(): Promise<void> {
    if (this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill('SIGKILL');
      await this.exited;
    }
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

function randomToken(length = 40): string {
  return crypto.randomBytes(length).toString('base64url').slice(0, length);
}

/** Bounded wait for the process to exit; fails the test rather than hanging. */
async function exitWithin(server: ServerProcess, ms: number) {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`server did not exit within ${ms} ms; output:\n${server.output}`)), ms); });
  try { return await Promise.race([server.exited, timeout]); } finally { clearTimeout(timer); }
}

test('server starts, enforces the management token, serves security headers and drains on SIGTERM', TIMEOUT, async () => {
  const token = randomToken();
  const server = await ServerProcess.start({ MANAGEMENT_API_TOKEN: token });
  try {
    await server.waitUntilListening();

    const health = await fetch(server.url('/api/health'));
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('connection'), 'keep-alive'); // Only a server that stops closes the connection with its answer.
    assert.equal((await health.json() as { status: string }).status, 'ok');
    for (const header of SECURITY_HEADERS) assert.ok(health.headers.get(header), `missing ${header}`);
    assert.equal(health.headers.get('x-frame-options'), 'DENY');

    assert.equal((await fetch(server.url('/api/stats'))).status, 401);
    assert.equal((await fetch(server.url('/api/stats'), { headers: { authorization: 'Bearer wrong-' + token } })).status, 401);
    const stats = await fetch(server.url('/api/stats'), { headers: { authorization: `Bearer ${token}` } });
    assert.equal(stats.status, 200);
    assert.equal(typeof (await stats.json() as { syncLinksCount: number }).syncLinksCount, 'number');
    assert.ok(fs.existsSync(path.join(server.dir, 'sync.db')), 'database created at DB_PATH');

    server.child.kill('SIGTERM');
    const { code, signal } = await exitWithin(server, 10_000);
    assert.equal(signal, null);
    assert.equal(code, 0);
    assert.match(server.output, /Draining background work/);
    assert.ok(!server.output.includes(token), 'token must not be logged');
    await assert.rejects(fetch(server.url('/api/health')));
  } finally { await server.dispose(); }
});

test('a request that is still running at SIGTERM gets its answer: the queue claims nothing meanwhile, and the connection its client keeps does not hold the shutdown', TIMEOUT, async () => {
  const token = randomToken();
  const workerModule = pathToFileURL(path.resolve(here, '..', 'services', 'queue', compiled ? 'queueWorker.js' : 'queueWorker.ts')).href;
  const server = await ServerProcess.start({ MANAGEMENT_API_TOKEN: token }, `
    import { QueueWorker } from ${JSON.stringify(workerModule)};
    const stop = QueueWorker.prototype.stop;
    QueueWorker.prototype.stop = function () { process.stdout.write('QUEUE_STOP\\n'); return stop.call(this); };
  `);
  const socket = new net.Socket();
  try {
    await server.waitUntilListening();
    let answer = '';
    socket.on('data', chunk => { answer += chunk.toString(); });
    socket.connect(server.port, '127.0.0.1');
    // Without its body the request waits in the server.
    socket.write(`POST /api/integrations/none/resync HTTP/1.1\r\nHost: sync\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n`);
    await server.waitForOutput(/incoming request/);
    assert.equal(server.child.kill('SIGTERM'), true);
    await server.waitForOutput(/QUEUE_STOP/);
    socket.write('{}');
    assert.deepEqual(await exitWithin(server, 10_000), { code: 0, signal: null });
    assert.match(answer, /\r\nconnection: close\r\n[^]*Integration none not found/);
  } finally {
    socket.destroy();
    await server.dispose();
  }
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  test(`server exits with code 1 when the 60-second ${signal} drain deadline expires`, TIMEOUT, async () => {
    const pollingModule = pathToFileURL(path.resolve(here, '..', 'services', 'polling', compiled ? 'pollingService.js' : 'pollingService.ts')).href;
    const server = await ServerProcess.start({ MANAGEMENT_API_TOKEN: randomToken() }, `
      import { PollingService } from ${JSON.stringify(pollingModule)};

      let expireDeadline;
      process.prependOnceListener(${JSON.stringify(signal)}, () => {
        const setRealTimeout = globalThis.setTimeout;
        globalThis.setTimeout = (callback, delay, ...args) => {
          const timer = setRealTimeout(callback, delay, ...args);
          if (delay === 60_000) {
            expireDeadline = () => {
              clearTimeout(timer);
              callback(...args);
            };
          }
          return timer;
        };
      });

      PollingService.prototype.stop = () => {
        // Keep the child alive like a stuck I/O operation and expire only a deadline armed before draining.
        setInterval(() => {}, 1000);
        if (expireDeadline) setImmediate(expireDeadline);
        return new Promise(() => {});
      };
    `);
    try {
      await server.waitUntilListening();

      assert.equal(server.child.kill(signal), true);
      assert.deepEqual(await exitWithin(server, 5000), { code: 1, signal: null });
    } finally { await server.dispose(); }
  });
}

for (const event of ['uncaughtException', 'unhandledRejection'] as const) {
  test(`an ${event} sends a crash alert and exits with code 1`, TIMEOUT, async () => {
    const alertModule = pathToFileURL(path.resolve(here, '..', 'services', 'notifications', compiled ? 'alertService.js' : 'alertService.ts')).href;
    const pollingModule = pathToFileURL(path.resolve(here, '..', 'services', 'polling', compiled ? 'pollingService.js' : 'pollingService.ts')).href;
    const crash = event === 'uncaughtException'
      ? `setImmediate(() => { throw new TypeError('crash-probe'); });`
      : `setImmediate(() => { void Promise.reject(new TypeError('crash-probe')); });`;
    const server = await ServerProcess.start({ MANAGEMENT_API_TOKEN: randomToken() }, `
      import { AlertService } from ${JSON.stringify(alertModule)};
      import { PollingService } from ${JSON.stringify(pollingModule)};

      AlertService.prototype.sendFailureAlert = async function (details) {
        process.stdout.write('CRASH_ALERT ' + JSON.stringify(details) + '\\n');
        return true;
      };
      PollingService.prototype.start = function () { ${crash} };
    `);
    try {
      const { code } = await exitWithin(server, 15_000);
      assert.equal(code, 1);
      const line = server.output.split('\n').find(l => l.startsWith('CRASH_ALERT '));
      assert.ok(line, `no crash alert; output:\n${server.output}`);
      const details = JSON.parse(line.slice('CRASH_ALERT '.length));
      assert.equal(details.title, 'Sync server crashed');
      assert.equal(details.permanent, true);
      assert.equal(details.triggerSource, 'SYSTEM');
      assert.match(details.message, new RegExp(event));
      assert.equal(details.error, 'TypeError: crash-probe');
    } finally { await server.dispose(); }
  });
}

test('a crash alert that cannot be sent does not prevent the shutdown', TIMEOUT, async () => {
  const alertModule = pathToFileURL(path.resolve(here, '..', 'services', 'notifications', compiled ? 'alertService.js' : 'alertService.ts')).href;
  const pollingModule = pathToFileURL(path.resolve(here, '..', 'services', 'polling', compiled ? 'pollingService.js' : 'pollingService.ts')).href;
  const server = await ServerProcess.start({ MANAGEMENT_API_TOKEN: randomToken() }, `
    import { AlertService } from ${JSON.stringify(alertModule)};
    import { PollingService } from ${JSON.stringify(pollingModule)};

    AlertService.prototype.sendFailureAlert = async function () { throw new Error('alert-store-unavailable'); };
    PollingService.prototype.start = function () { setImmediate(() => { throw new TypeError('crash-probe'); }); };
  `);
  try {
    const { code } = await exitWithin(server, 15_000);
    assert.equal(code, 1);
    // A rejected alert must not raise another unhandledRejection.
    assert.equal(server.output.match(/"msg":"(uncaughtException|unhandledRejection)"/g)?.length, 1, server.output);
  } finally { await server.dispose(); }
});

test('the server runs QUEUE_CONCURRENCY queue slots (default 3) and stops claiming before pacing stops at shutdown', TIMEOUT, async () => {
  const workerModule = pathToFileURL(path.resolve(here, '..', 'services', 'queue', compiled ? 'queueWorker.js' : 'queueWorker.ts')).href;
  const pauseModule = pathToFileURL(path.resolve(here, '..', 'services', 'queue', compiled ? 'rateLimitPause.js' : 'rateLimitPause.ts')).href;
  const preload = `
    import { QueueWorker } from ${JSON.stringify(workerModule)};
    import { RateLimitPause } from ${JSON.stringify(pauseModule)};

    const start = QueueWorker.prototype.start;
    QueueWorker.prototype.start = function () { process.stdout.write('QUEUE_SLOTS ' + this.slots.length + '\\n'); return start.call(this); };
    const stop = QueueWorker.prototype.stop;
    QueueWorker.prototype.stop = function () { process.stdout.write('QUEUE_STOP\\n'); return stop.call(this); };
    const stopPacing = RateLimitPause.prototype.stop;
    RateLimitPause.prototype.stop = function () { process.stdout.write('PACING_STOP\\n'); return stopPacing.call(this); };
  `;
  for (const [value, slots] of [[undefined, 3], ['4', 4]] as const) {
    const server = await ServerProcess.start({ MANAGEMENT_API_TOKEN: randomToken(), QUEUE_CONCURRENCY: value }, preload);
    try {
      await server.waitUntilListening();
      assert.match(server.output, new RegExp(`QUEUE_SLOTS ${slots}\\n`), `QUEUE_CONCURRENCY=${String(value)}`);
      assert.equal(server.child.kill('SIGTERM'), true);
      assert.deepEqual(await exitWithin(server, 10_000), { code: 0, signal: null });
      const queueStop = server.output.indexOf('QUEUE_STOP');
      assert.ok(queueStop >= 0 && queueStop < server.output.indexOf('PACING_STOP'), `the queue stops claiming before pacing stops; output:\n${server.output}`);
    } finally { await server.dispose(); }
  }
});

test('server refuses to start without MANAGEMENT_API_TOKEN', TIMEOUT, async () => {
  const server = await ServerProcess.start({});
  try {
    const { code } = await exitWithin(server, 15_000);
    assert.notEqual(code, 0);
    assert.match(server.output, /MANAGEMENT_API_TOKEN/);
    assert.doesNotMatch(server.output, /Sync server listening/);
  } finally { await server.dispose(); }
});

test('server refuses insecure mode on a non-loopback host', TIMEOUT, async () => {
  const server = await ServerProcess.start({ ALLOW_INSECURE_LOCAL: 'true', HOST: '0.0.0.0' });
  try {
    const { code } = await exitWithin(server, 15_000);
    assert.notEqual(code, 0);
    assert.match(server.output, /ALLOW_INSECURE_LOCAL requires HOST/);
  } finally { await server.dispose(); }
});

const SHORT_TOKEN_WARNING = /shorter than 32 characters/;
const NO_KEY_WARNING = /SETTINGS_ENCRYPTION_KEY is not set/;

test('startup warns about a short management token', TIMEOUT, async () => {
  const short = await ServerProcess.start({ MANAGEMENT_API_TOKEN: 'short-token', SETTINGS_ENCRYPTION_KEY: randomToken() });
  try {
    await short.waitUntilListening();
    assert.match(short.output, SHORT_TOKEN_WARNING);
  } finally { await short.dispose(); }

  const long = await ServerProcess.start({ MANAGEMENT_API_TOKEN: randomToken(), SETTINGS_ENCRYPTION_KEY: randomToken() });
  try {
    await long.waitUntilListening();
    assert.doesNotMatch(long.output, SHORT_TOKEN_WARNING);
  } finally { await long.dispose(); }
});

test('startup warns when SETTINGS_ENCRYPTION_KEY is not set and stays quiet when it is', TIMEOUT, async () => {
  const without = await ServerProcess.start({ MANAGEMENT_API_TOKEN: randomToken() });
  try {
    await without.waitUntilListening();
    assert.match(without.output, NO_KEY_WARNING);
  } finally { await without.dispose(); }

  const encryptionKey = randomToken();
  const withKey = await ServerProcess.start({ MANAGEMENT_API_TOKEN: randomToken(), SETTINGS_ENCRYPTION_KEY: encryptionKey });
  try {
    await withKey.waitUntilListening();
    assert.doesNotMatch(withKey.output, NO_KEY_WARNING);
    assert.ok(!withKey.output.includes(encryptionKey), 'encryption key must not be logged');
  } finally { await withKey.dispose(); }
});

const ROTATION_COMPLETE = /Encryption key rotation complete: the stored credentials that were encrypted with SETTINGS_ENCRYPTION_KEY_PREVIOUS are now encrypted with SETTINGS_ENCRYPTION_KEY; remove SETTINGS_ENCRYPTION_KEY_PREVIOUS/;
const PREVIOUS_KEY_UNUSED = /SETTINGS_ENCRYPTION_KEY_PREVIOUS is set, but no stored credential is encrypted with it; remove it/;

test('a start with SETTINGS_ENCRYPTION_KEY_PREVIOUS re-encrypts the stored credentials and logs it; the next start only asks to remove the variable', TIMEOUT, async () => {
  const oldKey = randomToken();
  const newKey = randomToken();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-rotation-'));
  const dbPath = path.join(dir, 'sync.db');
  const saved = new AppDatabase(dbPath, { encryptionKey: oldKey });
  // Reserved, never resolving hosts (RFC 2606); without a rule nothing contacts them.
  const jiraConnectionId = addJiraConnection(saved, { config: { baseUrl: 'https://jira.invalid' } });
  addFreshConnection(saved, { config: { domain: 'fresh.invalid' } });
  saved.close();
  const env = { MANAGEMENT_API_TOKEN: randomToken(), DB_PATH: dbPath, SETTINGS_ENCRYPTION_KEY: newKey, SETTINGS_ENCRYPTION_KEY_PREVIOUS: oldKey };
  const first = await ServerProcess.start(env);
  let second: ServerProcess | undefined;
  try {
    await first.waitUntilListening();
    const line = first.output.split('\n').find(l => ROTATION_COMPLETE.test(l));
    assert.ok(line, `no rotation line; output:\n${first.output}`);
    assert.equal((JSON.parse(line) as { reencrypted: number }).reencrypted, 2);
    assert.doesNotMatch(first.output, PREVIOUS_KEY_UNUSED);
    first.child.kill('SIGTERM');
    assert.equal((await exitWithin(first, 10_000)).code, 0);

    // The new key alone reads what was saved with the old one.
    const rotated = new AppDatabase(dbPath, { encryptionKey: newKey });
    try { assert.equal(rotated.getJiraConnectionConfig(jiraConnectionId)?.baseUrl, 'https://jira.invalid'); } finally { rotated.close(); }

    second = await ServerProcess.start(env);
    await second.waitUntilListening();
    assert.match(second.output, PREVIOUS_KEY_UNUSED);
    assert.doesNotMatch(second.output, ROTATION_COMPLETE);
    for (const output of [first.output, second.output]) {
      for (const key of [oldKey, newKey]) assert.ok(!output.includes(key), 'encryption keys must not be logged');
    }
  } finally {
    await second?.dispose();
    await first.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server refuses to start with SETTINGS_ENCRYPTION_KEY_PREVIOUS but no SETTINGS_ENCRYPTION_KEY, before it creates the database', TIMEOUT, async () => {
  const previousKey = randomToken();
  const server = await ServerProcess.start({ MANAGEMENT_API_TOKEN: randomToken(), SETTINGS_ENCRYPTION_KEY_PREVIOUS: previousKey });
  try {
    const { code } = await exitWithin(server, 15_000);
    assert.notEqual(code, 0);
    assert.match(server.output, /SETTINGS_ENCRYPTION_KEY_PREVIOUS is set without SETTINGS_ENCRYPTION_KEY/);
    // Only the refusal: the plaintext-storage warning belongs to a start that opens the database.
    assert.doesNotMatch(server.output, /SETTINGS_ENCRYPTION_KEY is not set/);
    assert.doesNotMatch(server.output, /Sync server listening/);
    assert.ok(!fs.existsSync(path.join(server.dir, 'sync.db')), 'no database created');
    assert.ok(!server.output.includes(previousKey), 'encryption key must not be logged');
  } finally { await server.dispose(); }
});

test('server starts cleanly when TRUST_PROXY is false or a numeric hop count', TIMEOUT, async () => {
  for (const trustProxy of ['false', '1']) {
    const server = await ServerProcess.start({ MANAGEMENT_API_TOKEN: randomToken(), TRUST_PROXY: trustProxy });
    try {
      await server.waitUntilListening();
      const health = await fetch(server.url('/api/health'));
      assert.equal(health.status, 200);
    } finally { await server.dispose(); }
  }
});

test('SPA fallback gates HTML routes behind session login and returns 404 JSON for unknown API routes', TIMEOUT, async () => {
  const token = randomToken();
  const server = await ServerProcess.start({ MANAGEMENT_API_TOKEN: token });
  try {
    await server.waitUntilListening();

    const unauthed = await fetch(server.url('/integrations/some-nested-view'), { redirect: 'manual' });
    assert.equal(unauthed.status, 302);
    assert.equal(unauthed.headers.get('location'), '/login');

    const loginPage = await fetch(server.url('/login'));
    assert.equal(loginPage.status, 200);
    for (const header of SECURITY_HEADERS) assert.ok(loginPage.headers.get(header), `missing ${header} on /login`);

    const loginRes = await fetch(server.url('/api/login'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: server.url('') },
      body: JSON.stringify({ token })
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0];

    const spa = await fetch(server.url('/integrations/some-nested-view'), { headers: { cookie } });
    assert.equal(spa.status, 200);
    assert.match(spa.headers.get('content-type') ?? '', /text\/html/i);
    for (const header of SECURITY_HEADERS) assert.ok(spa.headers.get(header), `missing ${header} on SPA fallback`);
    const html = await spa.text();
    assert.match(html, /<!DOCTYPE html>/i);
    assert.match(html, /syncApp\(/);

    const apiMissing = await fetch(server.url('/api/does-not-exist'), { headers: { authorization: `Bearer ${token}` } });
    assert.equal(apiMissing.status, 404);
    assert.match(apiMissing.headers.get('content-type') ?? '', /application\/json/i);
    assert.deepEqual(await apiMissing.json(), { error: 'Endpoint not found' });
    assert.ok(!server.output.includes(cookie), 'raw session cookie must not be logged');
  } finally { await server.dispose(); }
});

test('sessions persist across restarts with the same token and invalidate on token rotation', TIMEOUT, async () => {
  const token1 = randomToken();
  const token2 = randomToken();
  const server1 = await ServerProcess.start({ MANAGEMENT_API_TOKEN: token1 });
  const sharedDbPath = path.join(server1.dir, 'sync.db');
  let server2: ServerProcess | undefined;
  let server3: ServerProcess | undefined;
  try {
    await server1.waitUntilListening();
    const login = await fetch(server1.url('/api/login'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: server1.url('') },
      body: JSON.stringify({ token: token1 })
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie')!.split(';')[0];

    server1.child.kill('SIGTERM');
    assert.equal((await exitWithin(server1, 10_000)).code, 0);

    server2 = await ServerProcess.start({ MANAGEMENT_API_TOKEN: token1, DB_PATH: sharedDbPath });
    await server2.waitUntilListening();
    const sameTokenStats = await fetch(server2.url('/api/stats'), { headers: { cookie } });
    assert.equal(sameTokenStats.status, 200);

    server2.child.kill('SIGTERM');
    assert.equal((await exitWithin(server2, 10_000)).code, 0);

    server3 = await ServerProcess.start({ MANAGEMENT_API_TOKEN: token2, DB_PATH: sharedDbPath });
    await server3.waitUntilListening();
    const rotatedStats = await fetch(server3.url('/api/stats'), { headers: { cookie } });
    assert.equal(rotatedStats.status, 401);
    assert.ok(!server1.output.includes(cookie) && !server2.output.includes(cookie), 'session cookie must not be logged');
  } finally {
    await server3?.dispose();
    await server2?.dispose();
    await server1.dispose();
  }
});

test('retention settings wiring respects RETENTION_LOGS_DAYS and persists dashboard overrides across restart', TIMEOUT, async () => {
  const token = randomToken();
  const server1 = await ServerProcess.start({ MANAGEMENT_API_TOKEN: token, RETENTION_LOGS_DAYS: '7' });
  const sharedDbPath = path.join(server1.dir, 'sync.db');
  let server2: ServerProcess | undefined;
  try {
    await server1.waitUntilListening();
    const auth = { authorization: `Bearer ${token}` };

    const initial = await fetch(server1.url('/api/settings/retention'), { headers: auth });
    assert.equal(initial.status, 200);
    assert.deepEqual(await initial.json(), { logsDays: 7, source: 'environment' });

    const updated = await fetch(server1.url('/api/settings/retention'), {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ logsDays: 14 })
    });
    assert.equal(updated.status, 200);
    assert.deepEqual(await updated.json(), { success: true, logsDays: 14, source: 'settings' });

    server1.child.kill('SIGTERM');
    assert.equal((await exitWithin(server1, 10_000)).code, 0);

    server2 = await ServerProcess.start({ MANAGEMENT_API_TOKEN: token, RETENTION_LOGS_DAYS: '7', DB_PATH: sharedDbPath });
    await server2.waitUntilListening();
    const persisted = await fetch(server2.url('/api/settings/retention'), { headers: auth });
    assert.equal(persisted.status, 200);
    assert.deepEqual(await persisted.json(), { logsDays: 14, source: 'settings' });
  } finally {
    await server2?.dispose();
    await server1.dispose();
  }
});

test('TRUST_PROXY controls whether X-Forwarded-For isolates failed-auth rate limiting per client IP', TIMEOUT, async () => {
  for (const trustProxy of ['true', '127.0.0.1']) {
    const token = randomToken();
    const server = await ServerProcess.start({ MANAGEMENT_API_TOKEN: token, TRUST_PROXY: trustProxy });
    try {
      await server.waitUntilListening();
      for (let i = 0; i < 20; i++) {
        const res = await fetch(server.url('/api/stats'), {
          headers: { authorization: 'Bearer wrong', 'x-forwarded-for': '203.0.113.10' }
        });
        assert.equal(res.status, 401);
      }
      const lockedOut = await fetch(server.url('/api/stats'), {
        headers: { authorization: `Bearer ${token}`, 'x-forwarded-for': '203.0.113.10' }
      });
      assert.equal(lockedOut.status, 429);

      const otherClient = await fetch(server.url('/api/stats'), {
        headers: { authorization: `Bearer ${token}`, 'x-forwarded-for': '203.0.113.11' }
      });
      assert.equal(otherClient.status, 200, `TRUST_PROXY=${trustProxy} should isolate forwarded client IPs`);
    } finally { await server.dispose(); }
  }

  for (const trustProxy of ['false', '0']) {
    const token = randomToken();
    const server = await ServerProcess.start({ MANAGEMENT_API_TOKEN: token, TRUST_PROXY: trustProxy });
    try {
      await server.waitUntilListening();
      for (let i = 0; i < 20; i++) {
        const res = await fetch(server.url('/api/stats'), {
          headers: { authorization: 'Bearer wrong', 'x-forwarded-for': '203.0.113.10' }
        });
        assert.equal(res.status, 401);
      }
      const sharedSocket = await fetch(server.url('/api/stats'), {
        headers: { authorization: `Bearer ${token}`, 'x-forwarded-for': '203.0.113.11' }
      });
      assert.equal(sharedSocket.status, 429, `TRUST_PROXY=${trustProxy} must ignore X-Forwarded-For`);
    } finally { await server.dispose(); }
  }
});

test('the maintenance pause persists across restart: the server warns at startup and its queue worker claims nothing until the resume', TIMEOUT, async () => {
  const token = randomToken();
  const auth = { authorization: `Bearer ${token}` };
  const json = { ...auth, 'content-type': 'application/json' };
  const server1 = await ServerProcess.start({ MANAGEMENT_API_TOKEN: token });
  const sharedDbPath = path.join(server1.dir, 'sync.db');
  let server2: ServerProcess | undefined;
  try {
    await server1.waitUntilListening();
    const paused = await fetch(server1.url('/api/settings/maintenance'), { method: 'POST', headers: json, body: JSON.stringify({ paused: true }) });
    assert.equal(paused.status, 200);
    const { since } = await paused.json() as { since: string };
    server1.child.kill('SIGTERM');
    assert.equal((await exitWithin(server1, 10_000)).code, 0);

    const db = new AppDatabase(sharedDbPath);
    db.pushQueueJob({ id: 'held', type: 'MANUAL_SYNC', payload: {}, maxAttempts: 3 });
    db.close();

    server2 = await ServerProcess.start({ MANAGEMENT_API_TOKEN: token, DB_PATH: sharedDbPath });
    await server2.waitUntilListening();
    assert.match(server2.output, /Sync is paused for maintenance/);
    assert.deepEqual(await (await fetch(server2.url('/api/settings/maintenance'), { headers: auth })).json(), { paused: true, since, resumedAt: null });
    const job = async () => (await (await fetch(server2!.url('/api/queue/jobs/held'), { headers: auth })).json() as { job: { status: string; attempts: number } }).job;
    await new Promise(resolve => setTimeout(resolve, 3000)); // the worker ticks every 2 s
    const held = await job();
    assert.deepEqual([held.status, held.attempts], ['PENDING', 0]);

    const resumed = await fetch(server2.url('/api/settings/maintenance'), { method: 'POST', headers: json, body: JSON.stringify({ paused: false }) });
    assert.equal(resumed.status, 200);
    const deadline = Date.now() + 10_000;
    while ((await job()).attempts === 0) {
      assert.ok(Date.now() < deadline, 'the worker claims the job after the resume');
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  } finally {
    await server2?.dispose();
    await server1.dispose();
  }
});

test('the server wires the maintenance pause into polling and historical migration as well: no polling state, a migration start is 409', TIMEOUT, async () => {
  const token = randomToken();
  const auth = { authorization: `Bearer ${token}` };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-paused-'));
  const dbPath = path.join(dir, 'sync.db');
  const db = new AppDatabase(dbPath);
  setMaintenancePaused(db, true);
  // Reserved, never resolving hosts (RFC 2606): a server that polled or migrated anyway would record the failure.
  const now = new Date().toISOString();
  db.saveIntegration({
    id: 'paused-rule', name: 'Paused rule', enabled: true, direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    jiraProjectKey: 'P', jiraIssueType: 'Task', statusMappings: [], priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [], issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
    syncComments: true, syncInternalNotes: true, syncAttachments: true, syncInlineImages: false,
    jiraConnectionId: addJiraConnection(db, { config: { baseUrl: 'https://jira.invalid' } }),
    freshConnectionId: addFreshConnection(db, { config: { domain: 'fresh.invalid' } }),
    createdAt: now, updatedAt: now
  });
  db.close();
  const server = await ServerProcess.start({ MANAGEMENT_API_TOKEN: token, DB_PATH: dbPath });
  try {
    await server.waitUntilListening();
    await new Promise(resolve => setTimeout(resolve, 2500)); // the polling scheduler looks about once a second
    const status = await (await fetch(server.url('/api/polling/status'), { headers: auth })).json() as { states: unknown[] };
    assert.deepEqual(status.states, [], 'polling created no state for the enabled, connected rule');
    const start = await fetch(server.url('/api/migration/start'), {
      method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ integrationId: 'paused-rule', direction: 'JIRA_TO_FRESH' })
    });
    assert.equal(start.status, 409);
    assert.deepEqual(await start.json(), { error: MAINTENANCE_START_ERROR });
  } finally {
    await server.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a stored maintenance window in effect for one connection holds only its rules in the real server, until /end', TIMEOUT, async () => {
  const token = randomToken();
  const auth = { authorization: `Bearer ${token}` };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-window-'));
  const dbPath = path.join(dir, 'sync.db');
  const db = new AppDatabase(dbPath);
  // Reserved, never resolving hosts (RFC 2606): the free rule's polling and job fail there.
  const now = new Date().toISOString();
  for (const id of ['held', 'free']) {
    db.saveIntegration({
      id, name: `Rule ${id}`, enabled: true, direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
      jiraProjectKey: 'P', jiraIssueType: 'Task', statusMappings: [], priorityMappings: [],
      userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [], issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
      syncComments: true, syncInternalNotes: true, syncAttachments: true, syncInlineImages: false,
      jiraConnectionId: addJiraConnection(db, { id: `jira-${id}`, config: { baseUrl: `https://jira-${id}.invalid` } }),
      freshConnectionId: addFreshConnection(db, { id: `fresh-${id}`, config: { domain: `fresh-${id}.invalid` } }),
      createdAt: now, updatedAt: now
    });
  }
  db.saveMaintenanceWindow({ id: 'window', connectionId: 'jira-held', startsAt: new Date(Date.now() - 60_000).toISOString(),
    endsAt: new Date(Date.now() + 3_600_000).toISOString(), timezone: 'UTC', resumeMode: 'AUTO', reason: 'Upgrade' });
  // The held job is the older one of the two, so an ungated worker would take it first.
  for (const id of ['held', 'free']) db.pushQueueJob({ id: `job-${id}`, type: 'MANUAL_SYNC', payload: { integrationId: id, jiraKey: 'P-1' }, maxAttempts: 3 });
  db.close();
  const server = await ServerProcess.start({ MANAGEMENT_API_TOKEN: token, DB_PATH: dbPath });
  try {
    await server.waitUntilListening();
    assert.match(server.output, /A maintenance window is in effect/);
    assert.doesNotMatch(server.output, /Sync is paused for maintenance/);
    const get = async <T>(url: string) => await (await fetch(server.url(url), { headers: auth })).json() as T;
    const attempts = async (id: string) => (await get<{ job: { attempts: number } }>(`/api/queue/jobs/job-${id}`)).job.attempts;
    const until = async (done: () => Promise<boolean>, what: string) => {
      const deadline = Date.now() + 10_000;
      while (!await done()) {
        assert.ok(Date.now() < deadline, what);
        await new Promise(resolve => setTimeout(resolve, 200));
      }
    };
    await until(async () => await attempts('free') > 0, 'the worker claims the free rule\'s job');
    await new Promise(resolve => setTimeout(resolve, 2500)); // the worker ticks every 2 s
    assert.equal(await attempts('held'), 0);
    const { states } = await get<{ states: Array<{ integrationId: string }> }>('/api/polling/status');
    assert.deepEqual([...new Set(states.map(state => state.integrationId))], ['free']);

    const ended = await fetch(server.url('/api/settings/maintenance/windows/window/end'), { method: 'POST', headers: auth });
    assert.deepEqual(await ended.json(), { success: true, result: 'ENDED' });
    await until(async () => await attempts('held') > 0, 'the worker claims the job after the window ended');
  } finally {
    await server.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
