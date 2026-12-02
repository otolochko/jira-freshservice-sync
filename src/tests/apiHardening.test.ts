import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase } from '../db/database.js';
import { SECURITY_HEADERS, applySecurityHeaders } from '../services/http/securityHeaders.js';

async function fixture(token: string, now?: () => number) {
  const prior = process.env.MANAGEMENT_API_TOKEN;
  process.env.MANAGEMENT_API_TOKEN = token;
  const app = Fastify();
  const db = new AppDatabase(':memory:');
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {} as any, alertService: {} as any, now });
  await app.ready();
  return {
    request: (authorization: string, remoteAddress = '10.0.0.1', url = '/api/polling/status') =>
      app.inject({ method: 'GET', url, headers: { authorization }, remoteAddress }),
    async close() {
      await app.close(); db.close();
      if (prior === undefined) delete process.env.MANAGEMENT_API_TOKEN; else process.env.MANAGEMENT_API_TOKEN = prior;
    }
  };
}

test('a management token with surrounding whitespace authenticates with its trimmed value', async () => {
  const f = await fixture('  secret-token \n');
  try {
    assert.equal((await f.request('Bearer secret-token')).statusCode, 200);
    assert.equal((await f.request('Bearer wrong')).statusCode, 401);
  } finally { await f.close(); }
});

test('repeated failed authentication is throttled per client IP until the window ends', async () => {
  let clock = 1_000_000;
  const f = await fixture('secret-token', () => clock);
  try {
    for (let i = 0; i < 40; i++) assert.equal((await f.request('')).statusCode, 401); // no token: never counted
    for (let i = 0; i < 20; i++) assert.equal((await f.request('Bearer wrong')).statusCode, 401);
    const blocked = await f.request('Bearer wrong');
    assert.equal(blocked.statusCode, 429);
    assert.equal(blocked.json().error, 'Too many failed authentication attempts');
    assert.equal(blocked.headers['retry-after'], '300');
    // No guess is evaluated during lockout, not even the correct token.
    assert.equal((await f.request('Bearer secret-token')).statusCode, 429);

    assert.equal((await f.request('Bearer secret-token', '10.0.0.2')).statusCode, 200);
    assert.equal((await f.request('Bearer wrong', '10.0.0.2')).statusCode, 401);

    clock += 100_000;
    assert.equal((await f.request('Bearer wrong')).headers['retry-after'], '200');

    clock += 200_000;
    assert.equal((await f.request('Bearer secret-token')).statusCode, 200);
  } finally { await f.close(); }
});

test('the health endpoint is never throttled', async () => {
  const f = await fixture('secret-token');
  try {
    for (let i = 0; i < 20; i++) await f.request('Bearer wrong');
    assert.equal((await f.request('Bearer wrong')).statusCode, 429);
    assert.equal((await f.request('Bearer wrong', '10.0.0.1', '/api/health')).statusCode, 200);
  } finally { await f.close(); }
});

test('security headers are added to responses', async () => {
  const app = Fastify();
  applySecurityHeaders(app);
  app.get('/x', async () => ({ ok: true }));
  app.get('/own', async (_req, reply) => reply.header('x-frame-options', 'SAMEORIGIN').send('ok'));
  try {
    const res = await app.inject({ method: 'GET', url: '/x' });
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['x-frame-options'], 'DENY');
    assert.equal(res.headers['referrer-policy'], 'no-referrer');
    const csp = "default-src 'self'; script-src 'self' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";
    assert.equal(res.headers['content-security-policy'], csp);
    assert.equal(SECURITY_HEADERS['content-security-policy'], csp);
    assert.equal((await app.inject({ method: 'GET', url: '/own' })).headers['x-frame-options'], 'SAMEORIGIN');
  } finally { await app.close(); }
});

test('a full failure table keeps counting untracked clients against one shared budget', async () => {
  const f = await fixture('secret-token');
  try {
    for (let i = 0; i < 20; i++) await f.request('Bearer wrong', '10.9.9.9');
    for (let i = 0; i < 999; i++) await f.request('Bearer wrong', `10.${Math.floor(i / 250)}.${i % 250}.1`);
    // Table is full: untracked clients are still evaluated and counted, together.
    assert.equal((await f.request('Bearer secret-token', '172.16.0.1')).statusCode, 200);
    for (let i = 0; i < 20; i++) assert.equal((await f.request('Bearer wrong', `172.16.0.${i + 2}`)).statusCode, 401);
    assert.equal((await f.request('Bearer secret-token', '172.16.0.200')).statusCode, 429);
    // The locked-out client was not evicted.
    assert.equal((await f.request('Bearer secret-token', '10.9.9.9')).statusCode, 429);
  } finally { await f.close(); }
});

test('connection and webhook URLs reject embedded credentials even with custom hosts enabled', async () => {
  const priorToken = process.env.MANAGEMENT_API_TOKEN;
  const priorCustom = process.env.ALLOW_CUSTOM_PROVIDER_HOSTS;
  process.env.MANAGEMENT_API_TOKEN = 'secret-token';
  process.env.ALLOW_CUSTOM_PROVIDER_HOSTS = 'true';
  const app = Fastify();
  const db = new AppDatabase(':memory:');
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {} as any, alertService: { refreshDestinations: () => [] } as any });
  await app.ready();
  const headers = { authorization: 'Bearer secret-token' };
  try {
    for (const baseUrl of ['https://user:pass@tenant.atlassian.net', 'https://user@tenant.atlassian.net', 'https://:pass@jira.internal']) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/connections',
        headers,
        payload: { type: 'jira', name: 'Jira', config: { baseUrl, email: 'bot@example.com', apiToken: 'tok' } }
      });
      assert.equal(res.statusCode, 400, baseUrl);
    }
    for (const webhookUrl of ['https://user:pass@hooks.slack.com/services/x', 'https://user@hooks.slack.com/services/x', 'https://:pass@alerts.internal/hook']) {
      for (const url of ['/api/notifications', '/api/settings/notifications']) {
        const payload = url === '/api/notifications'
          ? { name: 'Hook', enabled: true, channel: 'SLACK', webhookUrl }
          : { enabled: true, channel: 'SLACK', webhookUrl };
        const res = await app.inject({ method: 'POST', url, headers, payload });
        assert.equal(res.statusCode, 400, `${url} ${webhookUrl}`);
      }
    }
  } finally {
    await app.close();
    db.close();
    if (priorToken === undefined) delete process.env.MANAGEMENT_API_TOKEN; else process.env.MANAGEMENT_API_TOKEN = priorToken;
    if (priorCustom === undefined) delete process.env.ALLOW_CUSTOM_PROVIDER_HOSTS; else process.env.ALLOW_CUSTOM_PROVIDER_HOSTS = priorCustom;
  }
});
