import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import Fastify from 'fastify';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase } from '../db/database.js';
import { AlertService } from '../services/notifications/alertService.js';

async function fixture() {
  const prior = { token: process.env.MANAGEMENT_API_TOKEN, custom: process.env.ALLOW_CUSTOM_PROVIDER_HOSTS };
  process.env.MANAGEMENT_API_TOKEN = 'test-management';
  delete process.env.ALLOW_CUSTOM_PROVIDER_HOSTS;
  const app = Fastify();
  const db = new AppDatabase(':memory:');
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {} as any, alertService: { refreshDestinations: () => [] } as any });
  await app.ready();
  const headers = { authorization: 'Bearer test-management' };
  return { app, db,
    post: (url: string, payload: any) => app.inject({ method: 'POST', url, headers, payload }),
    get: (url: string) => app.inject({ method: 'GET', url, headers }),
    async close() {
      await app.close(); db.close();
      for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.token], ['ALLOW_CUSTOM_PROVIDER_HOSTS', prior.custom]] as const) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    } };
}

test('provider and webhook settings reject internal and non-vendor hosts before any request is made', async () => {
  const f = await fixture();
  try {
    const jira = (baseUrl: string) => f.post('/api/connections', { type: 'jira', name: 'Jira', config: { baseUrl, email: 'a@example.com', apiToken: 'dummy' } });
    for (const url of [
      'http://localhost:8080', 'https://127.0.0.1', 'https://169.254.169.254/latest', 'https://jira.internal',
      'http://tenant.atlassian.net', 'https://atlassian.net.evil.example',
      'https://user:pass@tenant.atlassian.net', 'https://user@tenant.atlassian.net'
    ]) {
      const res = await jira(url);
      assert.equal(res.statusCode, 400, url);
      assert.match(res.body, /Invalid request body/, url);
    }
    for (const domain of ['localhost:3000', '10.0.0.5', 'tenant.freshservice.com.evil.example']) {
      assert.match((await f.post('/api/connections', { type: 'fresh', name: 'Fresh', config: { domain, apiKey: 'dummy' } })).body, /Invalid request body/, domain);
    }
    for (const webhookUrl of [
      'http://hooks.slack.com/services/x', 'https://127.0.0.1/hook', 'https://[::1]/hook',
      'https://localhost/hook', 'https://localhost./hook', 'https://intranet/hook',
      'https://alerts.internal/hook', 'https://alerts.internal./hook',
      'https://user:pass@hooks.slack.com/services/x', 'https://user@hooks.slack.com/services/x'
    ]) {
      assert.equal((await f.post('/api/settings/notifications', { enabled: true, channel: 'GENERIC_WEBHOOK', webhookUrl })).statusCode, 400, webhookUrl);
    }

    // The opt-in lifts the host restriction (validation passes; saving is all this checks),
    // while embedded credentials stay rejected.
    process.env.ALLOW_CUSTOM_PROVIDER_HOSTS = 'true';
    assert.equal((await f.post('/api/settings/notifications', { enabled: true, channel: 'GENERIC_WEBHOOK', webhookUrl: 'http://alerts.internal/hook' })).statusCode, 200);
    assert.equal((await jira('https://user:pass@jira.internal')).statusCode, 400);
    assert.equal((await f.post('/api/settings/notifications', { enabled: true, channel: 'GENERIC_WEBHOOK', webhookUrl: 'https://user:pass@alerts.internal/hook' })).statusCode, 400);
  } finally { await f.close(); }
});

test('the webhook URL is masked on read and kept when the form is saved without it', async () => {
  const f = await fixture();
  try {
    const secret = 'https://hooks.slack.com/services/T000/B000/secretsecret1234';
    assert.equal((await f.post('/api/settings/notifications', { enabled: true, channel: 'SLACK', webhookUrl: secret })).statusCode, 200);

    const read = await f.get('/api/settings/notifications');
    assert.doesNotMatch(read.body, /secretsecret/);
    assert.deepEqual({ ...(read.json() as any), notifyOnFailure: undefined, notifyOnPermanentFailOnly: undefined },
      { enabled: true, channel: 'SLACK', webhookUrl: '', webhookConfigured: true, webhookUrlMasked: 'https://hooks.slack.com/…1234', apiKey: '', apiKeyConfigured: false, apiKeyMasked: '', signingSecretConfigured: false, integrationIds: [], includeSystemAlerts: true, notifyOnFailure: undefined, notifyOnPermanentFailOnly: undefined });

    // The dashboard posts the form back with an empty URL.
    assert.equal((await f.post('/api/settings/notifications', { enabled: true, channel: 'TEAMS', webhookUrl: '' })).statusCode, 200);
    assert.equal(f.db.getNotificationConfig()!.webhookUrl, secret);
    assert.equal(f.db.getNotificationConfig()!.channel, 'TEAMS');
  } finally { await f.close(); }
});

test('enabling notifications without any webhook URL is still rejected', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.post('/api/settings/notifications', { enabled: true, channel: 'SLACK', webhookUrl: '' })).statusCode, 400);
  } finally { await f.close(); }
});

test('Discord notification settings accept and mask the webhook URL', async () => {
  const f = await fixture();
  try {
    const secret = 'https://discord.com/api/webhooks/123/secretsecret1234';
    assert.equal((await f.post('/api/settings/notifications', { enabled: true, channel: 'DISCORD', webhookUrl: secret })).statusCode, 200);
    const read = await f.get('/api/settings/notifications');
    assert.equal(read.json().channel, 'DISCORD');
    assert.equal(read.json().webhookUrl, '');
    assert.equal(read.json().webhookUrlMasked, 'https://discord.com/…1234');
    assert.doesNotMatch(read.body, /secretsecret/);
    assert.equal((await f.post('/api/settings/notifications', { enabled: true, channel: 'DISCORD', webhookUrl: '' })).statusCode, 200);
    assert.equal(f.db.getNotificationConfig()!.webhookUrl, secret);
  } finally { await f.close(); }
});

test('alert webhooks do not follow redirects', async () => {
  let webhookHits = 0;
  let redirectedHits = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/hook') {
      webhookHits++;
      res.writeHead(307, { location: '/elsewhere' });
      res.end();
    } else {
      redirectedHits++;
      res.end('ok');
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const priorCustom = process.env.ALLOW_CUSTOM_PROVIDER_HOSTS;
  delete process.env.ALLOW_CUSTOM_PROVIDER_HOSTS;
  try {
    const port = (server.address() as any).port;
    const db: any = { getNotifications: () => ([{ id: 'test-destination', name: 'Test', createdAt: '', updatedAt: '', enabled: true, channel: 'GENERIC_WEBHOOK', webhookUrl: `http://127.0.0.1:${port}/hook` }]) };
    const blocked = await new AlertService(db).sendTestAlert();
    assert.equal(blocked.success, false);
    assert.equal(webhookHits, 0);
    process.env.ALLOW_CUSTOM_PROVIDER_HOSTS = 'true';
    const result = await new AlertService(db).sendTestAlert();
    assert.equal(result.success, false);
    assert.equal(webhookHits, 1);
    assert.equal(redirectedHits, 0);
  } finally {
    if (priorCustom === undefined) delete process.env.ALLOW_CUSTOM_PROVIDER_HOSTS;
    else process.env.ALLOW_CUSTOM_PROVIDER_HOSTS = priorCustom;
    await new Promise(resolve => server.close(resolve));
  }
});
