import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { AppDatabase } from '../db/database.js';
import { apiRoutes } from '../routes/api.js';
import { registerDashboardRoutes } from '../routes/dashboard.js';
import { applySecurityHeaders } from '../services/http/securityHeaders.js';
import {
  SESSION_COOKIE_NAME,
  hashSessionToken,
  managementTokenDigest,
  sessionTtlMs
} from '../services/http/sessionAuth.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(here, '../../public');

function extractCookiePair(setCookieHeader: string | string[] | undefined): { nameValue: string; value: string; raw: string } {
  const raw = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  assert.ok(raw, 'expected Set-Cookie header');
  const first = raw.split(';')[0];
  const eq = first.indexOf('=');
  assert.ok(eq > 0, `unexpected cookie format: ${raw}`);
  return { nameValue: first, value: first.slice(eq + 1), raw };
}

async function createApp(options: {
  token?: string;
  insecure?: boolean;
  trustProxy?: boolean;
  now?: () => number;
  db?: AppDatabase;
  withDashboard?: boolean;
} = {}) {
  const priorToken = process.env.MANAGEMENT_API_TOKEN;
  const priorInsecure = process.env.ALLOW_INSECURE_LOCAL;
  if (options.token !== undefined) process.env.MANAGEMENT_API_TOKEN = options.token;
  else delete process.env.MANAGEMENT_API_TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = options.insecure ? 'true' : 'false';

  const app = Fastify({ trustProxy: options.trustProxy ?? false });
  const logs: Array<{ msg?: string; level?: number; origin?: string; expected?: string }> = [];
  app.addHook('onRequest', async (req) => {
    const origWarn = req.log.warn.bind(req.log);
    req.log.warn = ((...args: any[]) => {
      const obj = typeof args[0] === 'object' && args[0] !== null ? args[0] : {};
      const msg = typeof args[0] === 'string' ? args[0] : typeof args[1] === 'string' ? args[1] : undefined;
      logs.push({ ...obj, msg });
      return origWarn(...(args as [any]));
    }) as any;
  });
  applySecurityHeaders(app);
  const ownsDb = !options.db;
  const db = options.db ?? new AppDatabase(':memory:');
  await app.register(apiRoutes, {
    prefix: '/api',
    db,
    migrationEngine: {} as any,
    alertService: {} as any,
    now: options.now
  });
  if (options.withDashboard) {
    await registerDashboardRoutes(app, { db, publicDir, managementToken: options.token, now: options.now });
  }
  await app.ready();

  return {
    app,
    db,
    logs,
    async close() {
      await app.close();
      if (ownsDb) db.close();
      if (priorToken === undefined) delete process.env.MANAGEMENT_API_TOKEN;
      else process.env.MANAGEMENT_API_TOKEN = priorToken;
      if (priorInsecure === undefined) delete process.env.ALLOW_INSECURE_LOCAL;
      else process.env.ALLOW_INSECURE_LOCAL = priorInsecure;
    }
  };
}

test('sessionTtlMs defaults to 24h and clamps configured hours between 1 and 168', () => {
  assert.equal(sessionTtlMs(undefined), 24 * 3600_000);
  assert.equal(sessionTtlMs(''), 24 * 3600_000);
  assert.equal(sessionTtlMs('0'), 24 * 3600_000);
  assert.equal(sessionTtlMs('-5'), 24 * 3600_000);
  assert.equal(sessionTtlMs('abc'), 24 * 3600_000);
  assert.equal(sessionTtlMs('0.2'), 1 * 3600_000);
  assert.equal(sessionTtlMs('12'), 12 * 3600_000);
  assert.equal(sessionTtlMs('500'), 168 * 3600_000);
});

test('POST /api/login sets HttpOnly SameSite=Strict cookie, hashes token in SQLite, and authenticates API calls', async () => {
  const clock = 1_700_000_000_000;
  const f = await createApp({ token: '  my-secret-token  ', now: () => clock });
  try {
    const login = await f.app.inject({
      method: 'POST',
      url: '/api/login',
      headers: { host: 'localhost:3000', origin: 'http://localhost:3000' },
      payload: { token: 'my-secret-token' }
    });
    assert.equal(login.statusCode, 200);
    assert.equal(login.headers['cache-control'], 'no-store');
    const body = login.json();
    assert.equal(body.authenticated, true);
    assert.equal(body.expiresAt, new Date(clock + 24 * 3600_000).toISOString());

    const { nameValue, value, raw } = extractCookiePair(login.headers['set-cookie']);
    assert.ok(nameValue.startsWith(`${SESSION_COOKIE_NAME}=`));
    assert.match(raw, /HttpOnly/);
    assert.match(raw, /SameSite=Strict/);
    assert.match(raw, /Path=\//);
    assert.match(raw, /Max-Age=86400/);
    assert.doesNotMatch(raw, /; Secure/i, 'plain HTTP should not set Secure');

    // SQLite stores SHA-256 hash only, never the raw cookie value.
    const rawDb = (f.db as any).db;
    const rows = rawDb.prepare('SELECT token_hash, token_digest, created_at, expires_at FROM sessions').all() as Array<any>;
    assert.equal(rows.length, 1);
    assert.notEqual(rows[0].token_hash, value);
    assert.equal(rows[0].token_hash, hashSessionToken(value));
    assert.equal(rows[0].token_digest, managementTokenDigest('my-secret-token'));

    const stats = await f.app.inject({
      method: 'GET',
      url: '/api/stats',
      headers: { host: 'localhost:3000', cookie: nameValue }
    });
    assert.equal(stats.statusCode, 200);
    assert.equal(stats.headers['cache-control'], 'no-store');

    const session = await f.app.inject({
      method: 'GET',
      url: '/api/session',
      headers: { host: 'localhost:3000', cookie: nameValue }
    });
    assert.equal(session.statusCode, 200);
    assert.deepEqual(session.json(), { authenticated: true, mode: 'session', canLogout: true });

    // Same-origin POST succeeds with session cookie.
    const retention = await f.app.inject({
      method: 'POST',
      url: '/api/settings/retention',
      headers: { host: 'localhost:3000', origin: 'http://localhost:3000', cookie: nameValue },
      payload: { logsDays: 45 }
    });
    assert.equal(retention.statusCode, 200);
  } finally {
    await f.close();
  }
});

test('POST /api/login sets Secure cookie when served over HTTPS behind a trusted proxy', async () => {
  const f = await createApp({ token: 'secret-token', trustProxy: true });
  try {
    const login = await f.app.inject({
      method: 'POST',
      url: '/api/login',
      headers: {
        host: 'sync.example.com',
        'x-forwarded-proto': 'https',
        origin: 'https://sync.example.com'
      },
      payload: { token: 'secret-token' }
    });
    assert.equal(login.statusCode, 200);
    const { raw } = extractCookiePair(login.headers['set-cookie']);
    assert.match(raw, /; Secure/);
    assert.match(raw, /HttpOnly/);
    assert.match(raw, /SameSite=Strict/);
  } finally {
    await f.close();
  }
});

test('POST /api/login shares the 20-attempt failed-auth limiter and skips empty body attempts', async () => {
  let clock = 1_000_000;
  const f = await createApp({ token: 'secret-token', now: () => clock });
  try {
    const headers = { host: 'localhost:3000', origin: 'http://localhost:3000' };
    // Empty/missing tokens get 400 and do not consume the lockout budget.
    for (let i = 0; i < 25; i++) {
      const empty = await f.app.inject({ method: 'POST', url: '/api/login', headers, payload: { token: '   ' } });
      assert.equal(empty.statusCode, 400);
    }

    for (let i = 0; i < 20; i++) {
      const bad = await f.app.inject({ method: 'POST', url: '/api/login', headers, payload: { token: 'wrong' } });
      assert.equal(bad.statusCode, 401);
    }

    const lockedLogin = await f.app.inject({ method: 'POST', url: '/api/login', headers, payload: { token: 'secret-token' } });
    assert.equal(lockedLogin.statusCode, 429);
    assert.equal(lockedLogin.headers['retry-after'], '300');

    // Same IP is also locked out on Bearer API requests.
    const lockedBearer = await f.app.inject({
      method: 'GET',
      url: '/api/stats',
      headers: { authorization: 'Bearer secret-token' }
    });
    assert.equal(lockedBearer.statusCode, 429);

    clock += 300_000;
    const unlocked = await f.app.inject({ method: 'POST', url: '/api/login', headers, payload: { token: 'secret-token' } });
    assert.equal(unlocked.statusCode, 200);
  } finally {
    await f.close();
  }
});

test('expired or invalid cookies are rejected with 401, cleared, and never trigger 429 lockout', async () => {
  let clock = 1_700_000_000_000;
  const f = await createApp({ token: 'secret-token', now: () => clock });
  try {
    const login = await f.app.inject({
      method: 'POST',
      url: '/api/login',
      headers: { host: 'localhost:3000', origin: 'http://localhost:3000' },
      payload: { token: 'secret-token' }
    });
    const { nameValue } = extractCookiePair(login.headers['set-cookie']);

    // Advance past 24h TTL (polling does NOT slide expiry).
    clock += 24 * 3600_000;
    for (let i = 0; i < 30; i++) {
      const res = await f.app.inject({
        method: 'GET',
        url: '/api/stats',
        headers: { host: 'localhost:3000', cookie: nameValue }
      });
      assert.equal(res.statusCode, 401);
      const cleared = extractCookiePair(res.headers['set-cookie']);
      assert.match(cleared.raw, /Max-Age=0/);
    }

    // Admin is NOT locked out and can immediately log in again.
    const relogin = await f.app.inject({
      method: 'POST',
      url: '/api/login',
      headers: { host: 'localhost:3000', origin: 'http://localhost:3000' },
      payload: { token: 'secret-token' }
    });
    assert.equal(relogin.statusCode, 200);
  } finally {
    await f.close();
  }
});

test('POST /api/logout revokes session in SQLite, clears cookie, and is idempotent', async () => {
  const f = await createApp({ token: 'secret-token' });
  try {
    const headers = { host: 'localhost:3000', origin: 'http://localhost:3000' };
    const login = await f.app.inject({ method: 'POST', url: '/api/login', headers, payload: { token: 'secret-token' } });
    const { nameValue } = extractCookiePair(login.headers['set-cookie']);

    const logout = await f.app.inject({ method: 'POST', url: '/api/logout', headers: { ...headers, cookie: nameValue } });
    assert.equal(logout.statusCode, 200);
    assert.deepEqual(logout.json(), { ok: true });
    assert.match(extractCookiePair(logout.headers['set-cookie']).raw, /Max-Age=0/);

    const after = await f.app.inject({ method: 'GET', url: '/api/stats', headers: { host: 'localhost:3000', cookie: nameValue } });
    assert.equal(after.statusCode, 401);

    // Repeating logout with no valid session still succeeds and clears cookie.
    const repeat = await f.app.inject({ method: 'POST', url: '/api/logout', headers });
    assert.equal(repeat.statusCode, 200);
    assert.deepEqual(repeat.json(), { ok: true });
  } finally {
    await f.close();
  }
});

test('CSRF Origin check rejects foreign, null, and missing Origins for cookie auth while Bearer bypasses Origin', async () => {
  const f = await createApp({ token: 'secret-token' });
  try {
    const login = await f.app.inject({
      method: 'POST',
      url: '/api/login',
      headers: { host: 'localhost:3000', origin: 'http://localhost:3000' },
      payload: { token: 'secret-token' }
    });
    const { nameValue } = extractCookiePair(login.headers['set-cookie']);

    for (const badHeaders of [
      { host: 'localhost:3000', cookie: nameValue },
      { host: 'localhost:3000', origin: 'null', cookie: nameValue },
      { host: 'localhost:3000', origin: 'https://evil.example', cookie: nameValue }
    ]) {
      const res = await f.app.inject({
        method: 'POST',
        url: '/api/settings/retention',
        headers: badHeaders,
        payload: { logsDays: 15 }
      });
      assert.equal(res.statusCode, 403);
    }

    // Protocol mismatch logs a hint about TRUST_PROXY.
    const protoMismatch = await f.app.inject({
      method: 'POST',
      url: '/api/settings/retention',
      headers: { host: 'localhost:3000', origin: 'https://localhost:3000', cookie: nameValue },
      payload: { logsDays: 15 }
    });
    assert.equal(protoMismatch.statusCode, 403);
    assert.ok(f.logs.some(l => l.msg?.includes('TRUST_PROXY')), 'expected TRUST_PROXY hint in logs');

    // Login and logout also reject foreign or missing Origin.
    assert.equal((await f.app.inject({
      method: 'POST',
      url: '/api/login',
      headers: { host: 'localhost:3000', origin: 'https://evil.example' },
      payload: { token: 'secret-token' }
    })).statusCode, 403);
    assert.equal((await f.app.inject({
      method: 'POST',
      url: '/api/logout',
      headers: { host: 'localhost:3000' }
    })).statusCode, 403);

    // Bearer auth works for mutations without Origin (e.g. curl / scripts).
    const bearerPost = await f.app.inject({
      method: 'POST',
      url: '/api/settings/retention',
      headers: { host: 'localhost:3000', authorization: 'Bearer secret-token' },
      payload: { logsDays: 15 }
    });
    assert.equal(bearerPost.statusCode, 200);
    const bearerSession = await f.app.inject({
      method: 'GET',
      url: '/api/session',
      headers: { host: 'localhost:3000', authorization: 'Bearer secret-token' }
    });
    assert.deepEqual(bearerSession.json(), { authenticated: true, mode: 'bearer', canLogout: false });
  } finally {
    await f.close();
  }
});

test('rotating MANAGEMENT_API_TOKEN invalidates existing persisted sessions', async () => {
  const sharedDb = new AppDatabase(':memory:');
  try {
    const f1 = await createApp({ token: 'token-v1', db: sharedDb });
    const login = await f1.app.inject({
      method: 'POST',
      url: '/api/login',
      headers: { host: 'localhost:3000', origin: 'http://localhost:3000' },
      payload: { token: 'token-v1' }
    });
    const { nameValue } = extractCookiePair(login.headers['set-cookie']);
    await f1.close();

    const f2 = await createApp({ token: 'token-v2', db: sharedDb });
    const res = await f2.app.inject({
      method: 'GET',
      url: '/api/stats',
      headers: { host: 'localhost:3000', cookie: nameValue }
    });
    assert.equal(res.statusCode, 401);
    assert.equal(sharedDb.purgeExpiredSessions(Date.now(), managementTokenDigest('token-v2')), 1);
    await f2.close();
  } finally {
    sharedDb.close();
  }
});

test('dashboard HTML routes redirect unauthenticated browsers to /login and serve index.html once authenticated', async () => {
  const f = await createApp({ token: 'secret-token', withDashboard: true });
  try {
    for (const url of ['/', '/index.html', '/integrations/rule-1']) {
      const res = await f.app.inject({ method: 'GET', url });
      assert.equal(res.statusCode, 302, url);
      assert.equal(res.headers.location, '/login');
      assert.equal(res.headers['cache-control'], 'no-store');
    }

    const loginPage = await f.app.inject({ method: 'GET', url: '/login' });
    assert.equal(loginPage.statusCode, 200);
    assert.equal(loginPage.headers['cache-control'], 'no-store');
    assert.match(loginPage.body, /autocomplete="current-password"/);

    // Public assets needed by /login remain accessible.
    assert.equal((await f.app.inject({ method: 'GET', url: '/tailwind.css' })).statusCode, 200);
    assert.equal((await f.app.inject({ method: 'GET', url: '/sync-hub-favicon.svg' })).statusCode, 200);
    assert.equal((await f.app.inject({ method: 'GET', url: '/sync-hub-icon-light.svg' })).statusCode, 200);
    // The pre-paint theme script runs on the login page, before any session exists.
    const theme = await f.app.inject({ method: 'GET', url: '/assets/theme.js' });
    assert.equal(theme.statusCode, 200);
    assert.match(String(theme.headers['content-type']), /javascript/);
    assert.equal(theme.headers['cache-control'], 'public, max-age=0');
    assert.equal((await f.app.inject({ method: 'GET', url: '/assets/login.js' })).statusCode, 200);

    // The dashboard code is gated like the page that loads it, also through path variants the static server accepts.
    for (const url of ['/assets/dashboard.js', '/assets/DASHBOARD.JS', '/assets/./dashboard.js', '/vendor/../assets/dashboard.js', '/assets/dashboard%2Ejs']) {
      const res = await f.app.inject({ method: 'GET', url });
      assert.notEqual(res.statusCode, 200, url);
      assert.doesNotMatch(res.body, /function syncApp\(/, url);
    }
    const gated = await f.app.inject({ method: 'GET', url: '/assets/dashboard.js' });
    assert.equal(gated.statusCode, 401);
    assert.equal(gated.headers['cache-control'], 'no-store');
    assert.equal((await f.app.inject({ method: 'GET', url: '/sync-hub-icon-dark.svg' })).statusCode, 200);

    const loginRes = await f.app.inject({
      method: 'POST',
      url: '/api/login',
      headers: { host: 'localhost:3000', origin: 'http://localhost:3000' },
      payload: { token: 'secret-token' }
    });
    const { nameValue } = extractCookiePair(loginRes.headers['set-cookie']);

    for (const url of ['/', '/index.html', '/integrations/rule-1']) {
      const res = await f.app.inject({ method: 'GET', url, headers: { cookie: nameValue } });
      assert.equal(res.statusCode, 200, url);
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.match(res.body, /syncApp\(/);
    }
    const script = await f.app.inject({ method: 'GET', url: '/assets/dashboard.js', headers: { cookie: nameValue } });
    assert.equal(script.statusCode, 200);
    assert.equal(script.headers['cache-control'], 'no-store');
    assert.match(String(script.headers['content-type']), /^text\/javascript/);
    assert.match(script.body, /function syncApp\(/);

    // Authenticated user visiting /login redirects back to /.
    const alreadyIn = await f.app.inject({ method: 'GET', url: '/login', headers: { cookie: nameValue } });
    assert.equal(alreadyIn.statusCode, 302);
    assert.equal(alreadyIn.headers.location, '/');
  } finally {
    await f.close();
  }
});

test('ALLOW_INSECURE_LOCAL skips login for API and dashboard HTML and reports canLogout: false', async () => {
  const f = await createApp({ insecure: true, withDashboard: true });
  try {
    const dash = await f.app.inject({ method: 'GET', url: '/' });
    assert.equal(dash.statusCode, 200);
    assert.match(dash.body, /syncApp\(/);
    assert.equal((await f.app.inject({ method: 'GET', url: '/assets/dashboard.js' })).statusCode, 200);

    const loginRedirect = await f.app.inject({ method: 'GET', url: '/login' });
    assert.equal(loginRedirect.statusCode, 302);
    assert.equal(loginRedirect.headers.location, '/');

    const session = await f.app.inject({ method: 'GET', url: '/api/session' });
    assert.equal(session.statusCode, 200);
    assert.deepEqual(session.json(), { authenticated: true, mode: 'insecure_local', canLogout: false });
  } finally {
    await f.close();
  }
});

test('createSession caps active sessions and evicts the oldest rows', () => {
  const db = new AppDatabase(':memory:');
  try {
    const digest = managementTokenDigest('tok');
    for (let i = 1; i <= 5; i++) {
      db.createSession(`hash-${i}`, digest, i * 1000, 100_000, 3);
    }
    assert.equal(db.hasValidSession('hash-1', digest, 20_000), false);
    assert.equal(db.hasValidSession('hash-2', digest, 20_000), false);
    assert.equal(db.hasValidSession('hash-3', digest, 20_000), true);
    assert.equal(db.hasValidSession('hash-4', digest, 20_000), true);
    assert.equal(db.hasValidSession('hash-5', digest, 20_000), true);
  } finally {
    db.close();
  }
});
