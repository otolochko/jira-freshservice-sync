import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase, ConnectionUnreadableError, LegacyLinkConflictError } from '../db/database.js';
import { AlertService } from '../services/notifications/alertService.js';
import { FreshClient } from '../services/freshservice/freshClient.js';
import { JiraClient } from '../services/jira/jiraClient.js';
import { PollingService } from '../services/polling/pollingService.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { connectionReader } from '../services/sync/linkRow.js';
import { describeSameSiteHolder, RecordBusyError } from '../services/sync/handlerSteps.js';
import type { FreshConfig, IntegrationRule } from '../types/index.js';
import { addConnections, addFreshConnection, addJiraConnection, pinRuleOrder, saveConnectedIntegration, TEST_FRESH_CONFIG, TEST_JIRA_CONFIG } from './helpers/connections.js';

const TOKEN = 'connections-management-token';
const admin = { authorization: `Bearer ${TOKEN}` };

async function fixture(t: TestContext, options: { encryptionKey?: string; dbPath?: string; rateLimitPause?: RateLimitPause } = {}) {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const db = new AppDatabase(options.dbPath ?? ':memory:', { encryptionKey: options.encryptionKey });
  const app = Fastify();
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {} as any, alertService: new AlertService(db), rateLimitPause: options.rateLimitPause });
  await app.ready();
  t.after(async () => {
    await app.close();
    db.close();
    for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
      if (value === undefined) delete process.env[name!];
      else process.env[name!] = value;
    }
  });
  const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url, headers: admin, payload: payload as object | undefined });
  return { app, db, call };
}

/** Provider tests succeed; the secret each test used is recorded. */
function stubProviders(t: TestContext) {
  const jira = t.mock.method(JiraClient.prototype, 'testConnection', async () => ({ success: true, user: { accountId: 'jira-bot-1' } }));
  const fresh = t.mock.method(FreshClient.prototype, 'testConnection', async () => ({ success: true, agent: { id: 42 } }));
  return {
    jiraTokens: () => jira.mock.calls.map(call => (call.this as any).config.apiToken as string),
    freshKeys: () => fresh.mock.calls.map(call => (call.this as any).config.apiKey as string)
  };
}

/** An integration from before connections existed: enabled-or-not, with no connections assigned. */
const legacyRule = (id: string): IntegrationRule => ({ ...baseRule(id, { jiraConnectionId: '', freshConnectionId: '' }), enabled: false, jiraConnectionId: null, freshConnectionId: null });

const jiraBody = (over: Record<string, unknown> = {}) => ({ type: 'jira', name: 'Jira A', config: { baseUrl: 'https://a.atlassian.net', email: 'bot@example.com', apiToken: 'SECRET-JIRA-TOKEN', ...over } });
const freshBody = (over: Record<string, unknown> = {}) => ({ type: 'fresh', name: 'Fresh A', config: { platform: 'freshservice', domain: 'a.freshservice.com', apiKey: 'SECRET-FRESH-KEY', ...over } });
const ruleBody = (over: Record<string, unknown> = {}) => ({ id: 'rule', name: 'Rule', jiraProjectKey: 'P', jiraIssueType: 'Task', ...over });

const busyConnectionError = 'The connections of an integration cannot be changed while a sync job or historical migration for it is running; try again when it finishes';
const siteChangeConflict = {
  error: 'This connection already has synchronized records; pointing it at a different site would pair them with unrelated records. Confirm the site change only if it is the same site under a new address.',
  requiresConfirmation: true,
  usedBy: [{ id: 'rule', name: 'rule' }]
};

/** Stored connection configs that cannot be read: text V8's JSON.parse would quote, and a value encrypted while no key is set. */
const DAMAGED = 'SECRET-TOKEN-123';
const KEY_MISSING = 'enc:v1:abc';
const storeRawConfig = (db: AppDatabase, id: string, config: string) =>
  (db as any).db.prepare('UPDATE connections SET config = ? WHERE id = ?').run(config, id);
const rawConfig = (db: AppDatabase, id: string) =>
  ((db as any).db.prepare('SELECT config FROM connections WHERE id = ?').get(id) as { config: string }).config;
/** The fixed message of ConnectionUnreadableError; it is built from the row only. */
const unreadableError = (type: 'jira' | 'fresh', name: string, id: string, reason: 'KEY_MISSING' | 'DAMAGED') =>
  `${type === 'jira' ? 'Jira' : 'Freshworks'} connection "${name}" (${id}) cannot be read: ${reason === 'KEY_MISSING'
    ? 'SETTINGS_ENCRYPTION_KEY is required to read stored credentials; start the service with the key they were saved with, or replace its configuration on the Connections tab'
    : 'its stored configuration is not valid; replace its configuration on the Connections tab, or restore the database from a backup'}`;
const unreadableSiteConflict = {
  error: 'This connection has synchronized records, and its stored configuration cannot be read, so the new site cannot be compared with the old one. ' +
    'Confirm only if it is the site those records were synchronized with.',
  requiresConfirmation: true,
  usedBy: [{ id: 'rule', name: 'rule' }]
};

/** Records what console.error and console.warn are given during the test, errors with their stack. */
function captureConsole(t: TestContext) {
  const lines: string[] = [];
  for (const level of ['error', 'warn'] as const) {
    t.mock.method(console, level, (...args: unknown[]) => { lines.push(args.map(arg => typeof arg === 'string' ? arg : inspect(arg)).join(' ')); });
  }
  return () => lines.join('\n');
}

function addLinkedConnections(db: AppDatabase) {
  const ids = addConnections(db);
  db.saveIntegration(baseRule('rule', ids));
  db.saveSyncLink({ id: 'link', integrationId: 'rule', jiraIssueId: '1', jiraIssueKey: 'ABC-1', freshTicketId: 1, lastSyncedAt: '' });
  return ids;
}

function claimIntegrationJob(db: AppDatabase, integrationId: string) {
  const id = 'sync-job';
  db.pushQueueJob({ id, type: 'POLL_SYNC', payload: { integrationId, direction: 'JIRA_TO_FRESH', jiraKey: 'P-1' }, maxAttempts: 5 });
  const job = db.claimNextJob();
  assert.equal(job?.id, id);
  assert.equal(job?.status, 'PROCESSING');
  return id;
}

// ---------------------------------------------------------------------------------------------
// API: CRUD and redaction
// ---------------------------------------------------------------------------------------------

test('connections are created, listed without secrets, updated, re-tested and deleted', async t => {
  const f = await fixture(t);
  const providers = stubProviders(t);

  const jira = await f.call('POST', '/api/connections', jiraBody());
  assert.equal(jira.statusCode, 201);
  const fresh = await f.call('POST', '/api/connections', freshBody());
  assert.equal(fresh.statusCode, 201);
  // The bot identity is taken from the tested credentials when none is given.
  assert.equal(jira.json().connection.config.serviceAccountId, 'jira-bot-1');
  assert.equal(fresh.json().connection.config.serviceAgentId, 42);
  assert.doesNotMatch(jira.body + fresh.body, /SECRET-/);

  const list = await f.call('GET', '/api/connections');
  assert.equal(list.statusCode, 200);
  assert.doesNotMatch(list.body, /SECRET-|apiToken|apiKey/);
  const [first, second] = list.json().connections;
  assert.deepEqual(Object.keys(first).sort(), ['config', 'createdAt', 'id', 'name', 'type', 'updatedAt', 'usedBy']);
  assert.deepEqual(first, { ...jira.json().connection, updatedAt: first.updatedAt });
  assert.deepEqual(first.config, { baseUrl: 'https://a.atlassian.net', email: 'bot@example.com', serviceAccountId: 'jira-bot-1' });
  assert.deepEqual(second.config, { platform: 'freshservice', domain: 'a.freshservice.com', serviceAgentId: 42 });
  assert.deepEqual(first.usedBy, []);
  assert.deepEqual((await f.call('GET', '/api/connections?type=fresh')).json().connections.map((c: any) => c.id), [second.id]);
  assert.equal((await f.call('GET', '/api/connections?type=other')).statusCode, 400);

  // A blank secret keeps the stored one and the merged credentials are tested again.
  const kept = await f.call('PUT', `/api/connections/${first.id}`, { name: 'Jira renamed', config: { baseUrl: 'https://a.atlassian.net', email: 'bot@example.com', apiToken: '' } });
  assert.equal(kept.statusCode, 200);
  assert.equal(kept.json().connection.name, 'Jira renamed');
  assert.equal(f.db.getJiraConnectionConfig(first.id)!.apiToken, 'SECRET-JIRA-TOKEN');
  assert.deepEqual(providers.jiraTokens().slice(-1), ['SECRET-JIRA-TOKEN']);
  const rotated = await f.call('PUT', `/api/connections/${first.id}`, { config: { baseUrl: 'https://b.atlassian.net', email: 'bot@example.com', apiToken: 'ROTATED-TOKEN' } });
  assert.equal(rotated.statusCode, 200);
  assert.equal(f.db.getJiraConnectionConfig(first.id)!.apiToken, 'ROTATED-TOKEN');
  assert.equal(rotated.json().connection.name, 'Jira renamed', 'an omitted name is kept');
  assert.doesNotMatch(rotated.body, /ROTATED-TOKEN/);
  // The type is fixed: a Jira connection cannot be updated with Freshworks fields.
  assert.equal((await f.call('PUT', `/api/connections/${first.id}`, { config: freshBody().config })).statusCode, 400);
  assert.equal((await f.call('PUT', '/api/connections/missing', { config: jiraBody().config })).statusCode, 404);

  const retest = await f.call('POST', `/api/connections/${second.id}/test`);
  assert.equal(retest.statusCode, 200);
  assert.deepEqual(retest.json(), { success: true, agent: { id: 42 } });
  assert.deepEqual(providers.freshKeys().slice(-1), ['SECRET-FRESH-KEY']);
  assert.equal((await f.call('POST', '/api/connections/missing/test')).statusCode, 404);

  assert.deepEqual((await f.call('DELETE', `/api/connections/${second.id}`)).json(), { success: true });
  assert.equal((await f.call('DELETE', `/api/connections/${second.id}`)).statusCode, 404);
  assert.equal((await f.call('GET', '/api/connections')).json().connections.length, 1);
});

test('a connection that fails its test is neither created nor changed, and validation rejects bad bodies', async t => {
  const f = await fixture(t);
  t.mock.method(JiraClient.prototype, 'testConnection', async () => ({ success: false, error: 'HTTP 401 Unauthorized' }));
  const failed = await f.call('POST', '/api/connections', jiraBody());
  assert.equal(failed.statusCode, 400);
  assert.equal(failed.json().error, 'Connection failed: HTTP 401 Unauthorized');
  assert.equal(f.db.getConnections().length, 0);

  const id = addJiraConnection(f.db);
  const rejected = await f.call('PUT', `/api/connections/${id}`, { config: { baseUrl: 'https://a.atlassian.net', email: 'x@example.com', apiToken: 'new' } });
  assert.equal(rejected.statusCode, 400);
  assert.equal(f.db.getJiraConnectionConfig(id)!.apiToken, TEST_JIRA_CONFIG.apiToken);

  for (const body of [{ type: 'other', name: 'x', config: {} }, { type: 'jira', config: jiraBody().config }, { type: 'jira', name: 'x', config: { ...jiraBody().config, apiToken: '' } },
    { type: 'jira', name: 'x', config: { ...jiraBody().config, baseUrl: 'http://localhost' } }]) {
    assert.equal((await f.call('POST', '/api/connections', body)).statusCode, 400, JSON.stringify(body));
  }
  assert.equal((await f.app.inject({ method: 'GET', url: '/api/connections' })).statusCode, 401);
  // The singleton settings routes are gone.
  for (const [method, url] of [['GET', '/api/settings/jira'], ['POST', '/api/settings/jira'], ['GET', '/api/settings/fresh'], ['POST', '/api/settings/fresh']] as const) {
    assert.equal((await f.call(method, url, method === 'POST' ? {} : undefined)).statusCode, 404, url);
  }
});

test('validation errors name each failing config field by its full path and never echo secrets', async t => {
  const f = await fixture(t);
  const created = await f.call('POST', '/api/connections', { ...jiraBody({ baseUrl: 'https://example.com', email: 'not-an-email' }), name: '' });
  assert.equal(created.statusCode, 400);
  const { details } = created.json();
  assert.ok(details.fields['config.baseUrl']?.length, 'baseUrl is reported under its own path');
  assert.ok(details.fields['config.email']?.length, 'email is reported under its own path');
  assert.ok(details.fields.name?.length, 'top-level fields keep their name');
  assert.equal(details.fields.config, undefined, 'nothing is left under the bare `config` key');
  // The flatten() output stays, so existing consumers of fieldErrors keep working.
  assert.ok(details.fieldErrors.config.length);
  assert.ok(Array.isArray(details.formErrors));
  assert.doesNotMatch(created.body, /SECRET-JIRA-TOKEN/);

  const id = addFreshConnection(f.db);
  const updated = await f.call('PUT', `/api/connections/${id}`, { config: { platform: 'freshservice', domain: 'example.com', apiKey: 'SECRET-FRESH-KEY' } });
  assert.equal(updated.statusCode, 400);
  assert.ok(updated.json().details.fields['config.domain']?.length);
  assert.doesNotMatch(updated.body, /SECRET-FRESH-KEY/);
  assert.equal(f.db.getFreshConnectionConfig(id)!.domain, TEST_FRESH_CONFIG.domain);
});

test('a stored secret is reused only while the credential target is unchanged', async t => {
  const f = await fixture(t);
  const providers = stubProviders(t);
  const jiraId = addJiraConnection(f.db);
  const freshId = addFreshConnection(f.db);
  const jira = (over: Record<string, unknown>) => ({ config: { baseUrl: TEST_JIRA_CONFIG.baseUrl, email: TEST_JIRA_CONFIG.email, apiToken: '', ...over } });
  const fresh = (over: Record<string, unknown>) => ({ config: { platform: TEST_FRESH_CONFIG.platform, domain: TEST_FRESH_CONFIG.domain, apiKey: '', ...over } });
  const calls = () => providers.jiraTokens().length + providers.freshKeys().length;

  // A changed target without a new secret is rejected before any provider call and changes nothing.
  const rejections: Array<[string, unknown, string]> = [
    [jiraId, jira({ baseUrl: 'https://other.atlassian.net' }), 'config.apiToken'],
    [jiraId, jira({ email: 'someone-else@example.com' }), 'config.apiToken'],
    [jiraId, jira({ baseUrl: 'https://other.atlassian.net', apiToken: '   ' }), 'config.apiToken'],
    [freshId, fresh({ domain: 'other.freshservice.com' }), 'config.apiKey'],
    [freshId, fresh({ platform: 'freshdesk', domain: 'test.freshdesk.com' }), 'config.apiKey']
  ];
  for (const [id, body, field] of rejections) {
    const res = await f.call('PUT', `/api/connections/${id}`, body);
    assert.equal(res.statusCode, 400, JSON.stringify(body));
    assert.equal(res.json().error, 'Invalid request body');
    assert.ok(res.json().details.fields[field]?.length, field);
  }
  assert.equal(calls(), 0, 'no provider was contacted');
  assert.deepEqual(f.db.getJiraConnectionConfig(jiraId), TEST_JIRA_CONFIG);
  assert.deepEqual(f.db.getFreshConnectionConfig(freshId), TEST_FRESH_CONFIG);

  // The same changes with a new secret are accepted and tested with that secret only.
  assert.equal((await f.call('PUT', `/api/connections/${jiraId}`, jira({ baseUrl: 'https://other.atlassian.net', apiToken: 'NEW-TOKEN' }))).statusCode, 200);
  assert.deepEqual(providers.jiraTokens(), ['NEW-TOKEN']);
  assert.equal((await f.call('PUT', `/api/connections/${freshId}`, fresh({ domain: 'other.freshservice.com', apiKey: 'NEW-KEY' }))).statusCode, 200);
  assert.deepEqual(providers.freshKeys(), ['NEW-KEY']);

  // An unchanged target (apart from case and trailing slashes) keeps the stored secret.
  const other = f.db.getJiraConnectionConfig(jiraId)!;
  const same = await f.call('PUT', `/api/connections/${jiraId}`, { name: 'Renamed', config: { baseUrl: `${other.baseUrl.toUpperCase().replace('HTTPS', 'https')}/`, email: other.email.toUpperCase(), apiToken: '' } });
  assert.equal(same.statusCode, 200, same.body);
  assert.equal(f.db.getJiraConnectionConfig(jiraId)!.apiToken, 'NEW-TOKEN');
  assert.deepEqual(providers.jiraTokens().slice(-1), ['NEW-TOKEN']);
  const renamed = await f.call('PUT', `/api/connections/${freshId}`, { name: 'Fresh renamed', config: { platform: f.db.getFreshConnectionConfig(freshId)!.platform, domain: f.db.getFreshConnectionConfig(freshId)!.domain.toUpperCase(), serviceAgentId: 7 } });
  assert.equal(renamed.statusCode, 200, renamed.body);
  assert.equal(f.db.getFreshConnectionConfig(freshId)!.apiKey, 'NEW-KEY');
});

test('changing the site of a linked Jira connection requires confirmation and a new token', async t => {
  const f = await fixture(t);
  const providers = stubProviders(t);
  const { jiraConnectionId } = addLinkedConnections(f.db);
  const url = `/api/connections/${jiraConnectionId}`;
  const config = { ...TEST_JIRA_CONFIG, baseUrl: 'https://other.atlassian.net', apiToken: 'NEW-TOKEN' };

  const blank = await f.call('PUT', url, { config: { ...config, apiToken: '' } });
  assert.equal(blank.statusCode, 400);
  assert.ok(blank.json().details.fields['config.apiToken']?.length);

  const blocked = await f.call('PUT', url, { config });
  assert.equal(blocked.statusCode, 409);
  assert.deepEqual(blocked.json(), siteChangeConflict);
  assert.deepEqual(providers.jiraTokens(), []);
  assert.deepEqual(f.db.getJiraConnectionConfig(jiraConnectionId), TEST_JIRA_CONFIG);

  const confirmed = await f.call('PUT', url, { config, confirmSiteChange: true });
  assert.equal(confirmed.statusCode, 200, confirmed.body);
  assert.deepEqual(providers.jiraTokens(), ['NEW-TOKEN']);
  assert.deepEqual(f.db.getJiraConnectionConfig(jiraConnectionId), config);
});

test('changing either the domain or platform of a linked Freshworks connection requires confirmation', async t => {
  const f = await fixture(t);
  const providers = stubProviders(t);
  const { freshConnectionId } = addLinkedConnections(f.db);
  const url = `/api/connections/${freshConnectionId}`;
  const config = { ...TEST_FRESH_CONFIG, apiKey: 'NEW-KEY' };
  const domainChange = { ...config, domain: 'other.freshservice.com' };
  const platformChange = { ...config, platform: 'freshdesk' as const, domain: 'test.freshdesk.com' };

  for (const change of [domainChange, platformChange]) {
    const blocked = await f.call('PUT', url, { config: change, confirmSiteChange: false });
    assert.equal(blocked.statusCode, 409, blocked.body);
    assert.deepEqual(blocked.json(), siteChangeConflict);
    assert.deepEqual(providers.freshKeys(), []);
    assert.deepEqual(f.db.getFreshConnectionConfig(freshConnectionId), TEST_FRESH_CONFIG);
  }

  const sameSite = await f.call('PUT', url, { config: { ...TEST_FRESH_CONFIG, domain: ` ${config.domain.toUpperCase()} ` } });
  assert.equal(sameSite.statusCode, 200, sameSite.body);
  const confirmed = await f.call('PUT', url, { config: platformChange, confirmSiteChange: true });
  assert.equal(confirmed.statusCode, 200, confirmed.body);
  assert.deepEqual(providers.freshKeys(), [TEST_FRESH_CONFIG.apiKey, 'NEW-KEY']);
  assert.deepEqual(f.db.getFreshConnectionConfig(freshConnectionId), platformChange);
});

test('a creation intent alone requires site change confirmation until rejected', async t => {
  const f = await fixture(t);
  const providers = stubProviders(t);
  const ids = addConnections(f.db);
  f.db.saveIntegration(baseRule('rule', ids));
  f.db.beginCreationIntent('JIRA_TO_FRESH', 'ABC-1', 'rule', ids.jiraConnectionId);
  const url = `/api/connections/${ids.jiraConnectionId}`;
  const config = { ...TEST_JIRA_CONFIG, baseUrl: 'https://other.atlassian.net', apiToken: 'NEW-TOKEN' };

  const blocked = await f.call('PUT', url, { config });
  assert.equal(blocked.statusCode, 409);
  assert.deepEqual(blocked.json(), siteChangeConflict);
  assert.deepEqual(providers.jiraTokens(), []);
  assert.deepEqual(f.db.getJiraConnectionConfig(ids.jiraConnectionId), TEST_JIRA_CONFIG);

  f.db.setCreationIntentRejected('JIRA_TO_FRESH', 'ABC-1', true, ids.jiraConnectionId);
  const updated = await f.call('PUT', url, { config });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.deepEqual(providers.jiraTokens(), ['NEW-TOKEN']);
  assert.deepEqual(f.db.getJiraConnectionConfig(ids.jiraConnectionId), config);
});

test('a site change needs no confirmation when another connection holds the synchronized records', async t => {
  const f = await fixture(t);
  const providers = stubProviders(t);
  addLinkedConnections(f.db);
  const jiraId = addJiraConnection(f.db);
  const config = { ...TEST_JIRA_CONFIG, baseUrl: 'https://other.atlassian.net', apiToken: 'NEW-TOKEN' };

  const updated = await f.call('PUT', `/api/connections/${jiraId}`, { config });
  assert.equal(updated.statusCode, 200, updated.body);
  assert.deepEqual(providers.jiraTokens(), ['NEW-TOKEN']);
  assert.deepEqual(f.db.getJiraConnectionConfig(jiraId), config);
});

test('linked Jira connections allow credential and name edits and equivalent site URLs', async t => {
  const f = await fixture(t);
  const providers = stubProviders(t);
  const { jiraConnectionId } = addLinkedConnections(f.db);
  const url = `/api/connections/${jiraConnectionId}`;
  const emailChange = { ...TEST_JIRA_CONFIG, email: 'new-bot@example.com', apiToken: 'NEW-TOKEN' };
  const tokenRotation = { ...emailChange, apiToken: 'ROTATED-TOKEN' };
  const serviceAccountChange = { ...tokenRotation, serviceAccountId: 'new-bot-id' };

  for (const { config, name, stored } of [
    // Another account with the old bot ID carried over: the ID is resolved again from the new credentials.
    { config: emailChange, stored: { ...emailChange, serviceAccountId: 'jira-bot-1' } },
    { config: tokenRotation },
    { config: tokenRotation, name: 'Renamed Jira' },
    { config: serviceAccountChange }
  ]) {
    const updated = await f.call('PUT', url, { config, name });
    assert.equal(updated.statusCode, 200, updated.body);
    assert.deepEqual(f.db.getJiraConnectionConfig(jiraConnectionId), stored ?? config);
  }
  assert.equal(f.db.getConnection(jiraConnectionId)?.name, 'Renamed Jira');

  const baseUrl = ` ${serviceAccountChange.baseUrl.toUpperCase()}/// `;
  const sameSite = await f.call('PUT', url, { config: { ...serviceAccountChange, baseUrl, apiToken: '' } });
  assert.equal(sameSite.statusCode, 200, sameSite.body);
  assert.deepEqual(providers.jiraTokens(), ['NEW-TOKEN', 'ROTATED-TOKEN', 'ROTATED-TOKEN', 'ROTATED-TOKEN', 'ROTATED-TOKEN']);
});

test('an email change resolves a carried-over bot ID again but keeps one the operator changed', async t => {
  const f = await fixture(t);
  stubProviders(t);
  const jiraId = addJiraConnection(f.db);
  const url = `/api/connections/${jiraId}`;
  const moved = { ...TEST_JIRA_CONFIG, email: 'sa@serviceaccount.atlassian.com', apiToken: 'NEW-TOKEN' };

  assert.equal((await f.call('PUT', url, { config: { ...moved, email: 'SA@serviceaccount.atlassian.com', serviceAccountId: 'custom-bot' } })).statusCode, 200);
  assert.equal(f.db.getJiraConnectionConfig(jiraId)!.serviceAccountId, 'custom-bot');
  assert.equal((await f.call('PUT', url, { config: { ...moved, email: 'other@example.com', serviceAccountId: 'custom-bot' } })).statusCode, 200);
  assert.equal(f.db.getJiraConnectionConfig(jiraId)!.serviceAccountId, 'jira-bot-1');
  assert.equal((await f.call('PUT', url, { config: { ...moved, serviceAccountId: '' } })).statusCode, 200);
  assert.equal(f.db.getJiraConnectionConfig(jiraId)!.serviceAccountId, 'jira-bot-1');
});

test('a scoped-token connection stores a server-resolved cloud ID and is tested through the gateway', async t => {
  const f = await fixture(t);
  const jiraTest = t.mock.method(JiraClient.prototype, 'testConnection', async () => ({ success: true, user: { accountId: 'sa-bot' } }));
  const resolve = t.mock.method(JiraClient, 'resolveCloudId', async () => 'cloud-1');
  const tested = () => jiraTest.mock.calls.map(call => (call.this as any).config as Record<string, unknown>);

  const created = await f.call('POST', '/api/connections', jiraBody({ apiGateway: true, cloudId: 'injected', email: 'sa@serviceaccount.atlassian.com' }));
  assert.equal(created.statusCode, 201, created.body);
  const id = created.json().connection.id;
  assert.deepEqual(resolve.mock.calls.map(call => call.arguments[0]), ['https://a.atlassian.net']);
  assert.equal(tested()[0].cloudId, 'cloud-1', 'the credential test used the gateway route');
  assert.equal((jiraTest.mock.calls[0].this as any).apiBase, 'https://api.atlassian.com/ex/jira/cloud-1');
  assert.deepEqual(f.db.getJiraConnectionConfig(id), { baseUrl: 'https://a.atlassian.net', email: 'sa@serviceaccount.atlassian.com', apiToken: 'SECRET-JIRA-TOKEN', serviceAccountId: 'sa-bot', cloudId: 'cloud-1' });
  assert.deepEqual(created.json().connection.config, { baseUrl: 'https://a.atlassian.net', email: 'sa@serviceaccount.atlassian.com', serviceAccountId: 'sa-bot', cloudId: 'cloud-1' });

  // Without the flag the route goes back to the site URL; a body cloudId is never taken.
  const site = await f.call('PUT', `/api/connections/${id}`, { config: { baseUrl: 'https://a.atlassian.net', email: 'sa@serviceaccount.atlassian.com', serviceAccountId: 'sa-bot', apiToken: '', cloudId: 'injected' } });
  assert.equal(site.statusCode, 200, site.body);
  assert.equal(f.db.getJiraConnectionConfig(id)!.cloudId, undefined);
  assert.equal(site.json().connection.config.cloudId, undefined);
  assert.equal(resolve.mock.calls.length, 1);

  // A resolver failure is a 400 before the credential test, and nothing changes.
  resolve.mock.mockImplementation(async () => { throw new Error('The site did not return a valid cloud ID'); });
  const failed = await f.call('POST', '/api/connections', jiraBody({ apiGateway: true }));
  assert.equal(failed.statusCode, 400);
  assert.equal(failed.json().error, 'Could not resolve the Jira cloud ID: The site did not return a valid cloud ID');
  assert.equal(jiraTest.mock.calls.length, 2);
  assert.equal(f.db.getConnections('jira').length, 1);
});

test('switching a linked connection to a scoped token on the same site needs no confirmation and keeps the stored token', async t => {
  const f = await fixture(t);
  const providers = stubProviders(t);
  const resolve = t.mock.method(JiraClient, 'resolveCloudId', async () => 'cloud-1');
  const { jiraConnectionId } = addLinkedConnections(f.db);
  const url = `/api/connections/${jiraConnectionId}`;
  const config = { baseUrl: TEST_JIRA_CONFIG.baseUrl, email: TEST_JIRA_CONFIG.email, serviceAccountId: TEST_JIRA_CONFIG.serviceAccountId };

  // The 400 secret check and the 409 site check come first and make no remote call at all.
  assert.equal((await f.call('PUT', url, { config: { ...config, email: 'x@example.com', apiToken: '', apiGateway: true } })).statusCode, 400);
  assert.equal((await f.call('PUT', url, { config: { ...config, baseUrl: 'https://other.atlassian.net', apiToken: 'NEW', apiGateway: true } })).statusCode, 409);
  assert.equal(resolve.mock.calls.length, 0);
  assert.deepEqual(providers.jiraTokens(), []);

  const switched = await f.call('PUT', url, { config: { ...config, apiToken: '', apiGateway: true } });
  assert.equal(switched.statusCode, 200, switched.body);
  assert.deepEqual(f.db.getJiraConnectionConfig(jiraConnectionId), { ...TEST_JIRA_CONFIG, cloudId: 'cloud-1' });
  assert.deepEqual(providers.jiraTokens(), [TEST_JIRA_CONFIG.apiToken]);
});

test('a 401 on the site URL suggests the scoped-token option', async t => {
  const f = await fixture(t);
  t.mock.method(JiraClient.prototype, 'testConnection', async () => ({ success: false, error: 'Request failed with status code 401', status: 401 }));
  t.mock.method(JiraClient, 'resolveCloudId', async () => 'cloud-1');
  const site = await f.call('POST', '/api/connections', jiraBody());
  assert.equal(site.statusCode, 400);
  assert.match(site.json().error, /status code 401\. If this is a scoped API token or a service account, enable "Scoped API token \/ service account"$/);
  const gateway = await f.call('POST', '/api/connections', jiraBody({ apiGateway: true }));
  assert.equal(gateway.json().error, 'Connection failed: Request failed with status code 401');
});

test('a connection deleted during verification stays deleted and PUT returns 404', async t => {
  const f = await fixture(t);
  const jiraId = addJiraConnection(f.db);
  const verify = t.mock.method(JiraClient.prototype, 'testConnection', async () => {
    assert.deepEqual(f.db.deleteConnection(jiraId), { status: 'removed' });
    return { success: true, user: { accountId: 'jira-bot-1' } };
  });

  const updated = await f.call('PUT', `/api/connections/${jiraId}`, { config: { ...TEST_JIRA_CONFIG, apiToken: 'NEW-TOKEN' } });
  assert.equal(verify.mock.callCount(), 1);
  assert.equal(updated.statusCode, 404, updated.body);
  assert.deepEqual(updated.json(), { error: 'Connection not found' });
  assert.equal(f.db.getConnection(jiraId), null);
});

test('PUT /api/connections/:id catches sync data created while verification is in flight and rejects unconfirmed site changes with 409', async t => {
  const f = await fixture(t);
  const ids = addConnections(f.db);
  f.db.saveIntegration(baseRule('rule', ids));
  const nextConfig = { ...TEST_JIRA_CONFIG, baseUrl: 'https://other.atlassian.net', apiToken: 'NEW-TOKEN' };

  t.mock.method(JiraClient.prototype, 'testConnection', async () => {
    // Sync creates a link after the pre-check ran but before updateConnectionIfSafe commits.
    f.db.saveSyncLink({ id: 'race-link', integrationId: 'rule', jiraIssueId: '1', jiraIssueKey: 'ABC-1', freshTicketId: 1, lastSyncedAt: '' });
    return { success: true, user: { accountId: 'jira-bot-1' } };
  });

  const blocked = await f.call('PUT', `/api/connections/${ids.jiraConnectionId}`, { config: nextConfig });
  assert.equal(blocked.statusCode, 409, blocked.body);
  assert.deepEqual(blocked.json(), siteChangeConflict);
  assert.deepEqual(f.db.getJiraConnectionConfig(ids.jiraConnectionId), TEST_JIRA_CONFIG);
});

test('PUT /api/connections/:id rejects concurrent site/target changes during verification with 409', async t => {
  const f = await fixture(t);
  const jiraId = addJiraConnection(f.db);
  const concurrentConfig = { ...TEST_JIRA_CONFIG, baseUrl: 'https://concurrent.atlassian.net', apiToken: 'CONCURRENT-TOKEN' };

  t.mock.method(JiraClient.prototype, 'testConnection', async () => {
    const current = f.db.getConnection(jiraId)!;
    assert.equal(current.type, 'jira');
    f.db.updateConnection({ ...current, config: concurrentConfig });
    return { success: true, user: { accountId: 'jira-bot-1' } };
  });

  const conflict = await f.call('PUT', `/api/connections/${jiraId}`, {
    config: { ...TEST_JIRA_CONFIG, baseUrl: 'https://other.atlassian.net', apiToken: 'NEW-TOKEN' }
  });
  assert.equal(conflict.statusCode, 409, conflict.body);
  assert.match(conflict.json().error, /modified concurrently/);
  assert.deepEqual(f.db.getJiraConnectionConfig(jiraId), concurrentConfig);
});

test('getLogs orders same-second entries deterministically newest-first using rowid DESC', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  for (const id of ['log-1', 'log-2', 'log-3']) {
    db.addLog({ id, triggerSource: 'MANUAL', action: 'UPDATE_TICKET', status: 'SUCCESS', message: id });
  }
  (db as any).db.prepare("UPDATE sync_logs SET created_at = '2026-11-23 10:00:00'").run();
  assert.deepEqual(db.getLogs(10, 0).map(l => l.id), ['log-3', 'log-2', 'log-1']);
});

// ---------------------------------------------------------------------------------------------
// API: connections whose configuration cannot be read (JFSHD-142)
// ---------------------------------------------------------------------------------------------

test('GET /api/connections lists an unreadable connection in its place with the fixed reason and no config', async t => {
  const f = await fixture(t);
  const logged = captureConsole(t);
  const readable = addJiraConnection(f.db, { name: 'Readable Jira' });
  const damaged = addJiraConnection(f.db, { name: 'Damaged Jira' });
  const locked = addFreshConnection(f.db, { name: 'Locked Fresh' });
  storeRawConfig(f.db, damaged, DAMAGED);
  storeRawConfig(f.db, locked, KEY_MISSING);
  // Oldest first by created_at, not by insertion: the unreadable rows are sorted like the others.
  for (const [id, createdAt] of [[locked, '2026-01-01 00:00:00'], [readable, '2026-01-02 00:00:00'], [damaged, '2026-01-03 00:00:00']]) {
    (f.db as any).db.prepare('UPDATE connections SET created_at = ? WHERE id = ?').run(createdAt, id);
  }
  f.db.saveIntegration(baseRule('rule', { jiraConnectionId: damaged, freshConnectionId: locked }));

  const list = await f.call('GET', '/api/connections');
  assert.equal(list.statusCode, 200);
  assert.doesNotMatch(list.body, /secret|apiToken|apiKey|enc:v1/i);
  const [first, second, third] = list.json().connections;
  assert.deepEqual([first.id, second.id, third.id], [locked, readable, damaged]);
  assert.deepEqual(Object.keys(first).sort(), ['createdAt', 'error', 'id', 'name', 'type', 'unreadable', 'updatedAt', 'usedBy']);
  assert.deepEqual(first, {
    id: locked, name: 'Locked Fresh', type: 'fresh', createdAt: '2026-01-01 00:00:00', updatedAt: first.updatedAt,
    usedBy: [{ id: 'rule', name: 'rule' }], unreadable: true, error: unreadableError('fresh', 'Locked Fresh', locked, 'KEY_MISSING')
  });
  assert.deepEqual(third, {
    id: damaged, name: 'Damaged Jira', type: 'jira', createdAt: '2026-01-03 00:00:00', updatedAt: third.updatedAt,
    usedBy: [{ id: 'rule', name: 'rule' }], unreadable: true, error: unreadableError('jira', 'Damaged Jira', damaged, 'DAMAGED')
  });
  assert.equal(typeof first.updatedAt, 'string');
  // A readable connection is listed as before.
  assert.deepEqual(Object.keys(second).sort(), ['config', 'createdAt', 'id', 'name', 'type', 'updatedAt', 'usedBy']);
  assert.deepEqual(second.config, { baseUrl: TEST_JIRA_CONFIG.baseUrl, email: TEST_JIRA_CONFIG.email, serviceAccountId: TEST_JIRA_CONFIG.serviceAccountId });

  const byType = async (type: string) => (await f.call('GET', `/api/connections?type=${type}`)).json().connections.map((c: any) => [c.id, c.unreadable ?? false]);
  assert.deepEqual(await byType('jira'), [[readable, false], [damaged, true]]);
  assert.deepEqual(await byType('fresh'), [[locked, true]]);
  assert.doesNotMatch(logged(), /SECRET/);
});

test('a connection saved with a key and read without one is listed unreadable and repaired by a full replacement', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'connections-unreadable-'));
  const file = path.join(dir, 'sync.db');
  const keyed = new AppDatabase(file, { encryptionKey: 'connection-test-key' });
  const id = addJiraConnection(keyed, { name: 'Saved with a key' });
  keyed.close();

  const f = await fixture(t, { dbPath: file });
  // Registered after the fixture: after-hooks run in order, so the database is closed before its directory is removed.
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const providers = stubProviders(t);
  assert.match(rawConfig(f.db, id), /^enc:v1:/);
  const before = (await f.call('GET', '/api/connections')).json().connections;
  assert.deepEqual(before.map((c: any) => [c.id, c.unreadable, c.error, c.config]),
    [[id, true, unreadableError('jira', 'Saved with a key', id, 'KEY_MISSING'), undefined]]);

  const config = { baseUrl: 'https://a.atlassian.net', email: 'bot@example.com', apiToken: 'NEW-TOKEN' };
  const replaced = await f.call('PUT', `/api/connections/${id}`, { config });
  assert.equal(replaced.statusCode, 200, replaced.body);
  assert.doesNotMatch(replaced.body, /NEW-TOKEN/);
  assert.deepEqual(providers.jiraTokens(), ['NEW-TOKEN']);
  // Without a key the replacement is stored as plaintext JSON and can be read again.
  assert.deepEqual(JSON.parse(rawConfig(f.db, id)), { ...config, serviceAccountId: 'jira-bot-1' });
  assert.deepEqual(f.db.getJiraConnectionConfig(id), { ...config, serviceAccountId: 'jira-bot-1' });

  const after = (await f.call('GET', '/api/connections')).json().connections;
  assert.equal(after.length, 1);
  assert.deepEqual(after[0], replaced.json().connection);
  assert.equal(after[0].name, 'Saved with a key', 'an omitted name is kept');
  assert.equal(after[0].unreadable, undefined);
  assert.deepEqual(after[0].config, { baseUrl: config.baseUrl, email: config.email, serviceAccountId: 'jira-bot-1' });
});

test('testing an unreadable connection returns 409 with its fixed reason and contacts no provider', async t => {
  const f = await fixture(t);
  const logged = captureConsole(t);
  const providers = stubProviders(t);
  const jira = addJiraConnection(f.db, { name: 'Damaged Jira' });
  const fresh = addFreshConnection(f.db, { name: 'Locked Fresh' });
  storeRawConfig(f.db, jira, '{"x":SECRET-FIELD');
  storeRawConfig(f.db, fresh, KEY_MISSING);

  for (const [id, error] of [[jira, unreadableError('jira', 'Damaged Jira', jira, 'DAMAGED')], [fresh, unreadableError('fresh', 'Locked Fresh', fresh, 'KEY_MISSING')]]) {
    const res = await f.call('POST', `/api/connections/${id}/test`);
    assert.equal(res.statusCode, 409, res.body);
    assert.deepEqual(res.json(), { error });
    assert.doesNotMatch(res.body, /SECRET/);
  }
  assert.deepEqual([...providers.jiraTokens(), ...providers.freshKeys()], []);
  assert.doesNotMatch(logged(), /SECRET/);
});

test('replacing an unreadable connection requires the secret and the right type before any provider call', async t => {
  const f = await fixture(t);
  const providers = stubProviders(t);
  const resolve = t.mock.method(JiraClient, 'resolveCloudId', async () => 'cloud-1');
  const jira = addJiraConnection(f.db);
  const fresh = addFreshConnection(f.db);
  storeRawConfig(f.db, jira, DAMAGED);
  storeRawConfig(f.db, fresh, KEY_MISSING);
  const tokenMessage = 'Enter the API token: the stored configuration of this connection cannot be read';
  const keyMessage = 'Enter the API key: the stored configuration of this connection cannot be read';
  const jiraConfig = { baseUrl: TEST_JIRA_CONFIG.baseUrl, email: TEST_JIRA_CONFIG.email };
  const freshConfig = { platform: TEST_FRESH_CONFIG.platform, domain: TEST_FRESH_CONFIG.domain };

  const missingSecret: Array<[string, unknown, string, string]> = [
    [jira, { config: { ...jiraConfig, apiToken: '' } }, 'config.apiToken', tokenMessage],
    [jira, { config: { ...jiraConfig, apiToken: '   ' } }, 'config.apiToken', tokenMessage],
    [jira, { name: 'Renamed', config: { ...jiraConfig, apiGateway: true } }, 'config.apiToken', tokenMessage],
    [jira, { config: jiraConfig, confirmSiteChange: true }, 'config.apiToken', tokenMessage],
    [fresh, { config: { ...freshConfig, apiKey: '' } }, 'config.apiKey', keyMessage],
    [fresh, { config: freshConfig }, 'config.apiKey', keyMessage]
  ];
  for (const [id, body, field, message] of missingSecret) {
    const res = await f.call('PUT', `/api/connections/${id}`, body);
    assert.equal(res.statusCode, 400, JSON.stringify(body));
    assert.equal(res.json().error, 'Invalid request body');
    assert.deepEqual(res.json().details.fields, { [field]: [message] });
  }
  // The type is fixed by the row: Freshworks fields on an unreadable Jira connection are rejected, and the other way round.
  const wrongType = await f.call('PUT', `/api/connections/${jira}`, { config: freshBody().config });
  assert.equal(wrongType.statusCode, 400);
  assert.ok(wrongType.json().details.fields['config.baseUrl']?.length);
  assert.equal((await f.call('PUT', `/api/connections/${fresh}`, { config: jiraBody().config })).statusCode, 400);
  assert.doesNotMatch(wrongType.body, /SECRET/);

  assert.deepEqual([...providers.jiraTokens(), ...providers.freshKeys()], [], 'no provider was contacted');
  assert.equal(resolve.mock.callCount(), 0);
  assert.equal(rawConfig(f.db, jira), DAMAGED);
  assert.equal(rawConfig(f.db, fresh), KEY_MISSING);
  assert.deepEqual(f.db.getConnectionSummaries().map(c => c.name), ['Jira', 'Freshworks']);
});

test('replacing an unreadable connection with synchronized records needs confirmation, asked before any provider call', async t => {
  const f = await fixture(t);
  const providers = stubProviders(t);
  const { jiraConnectionId, freshConnectionId } = addLinkedConnections(f.db);
  storeRawConfig(f.db, jiraConnectionId, DAMAGED);
  storeRawConfig(f.db, freshConnectionId, KEY_MISSING);
  // The same site as before still asks: the old site cannot be read, so it cannot be compared.
  const jiraConfig = { ...TEST_JIRA_CONFIG, apiToken: 'NEW-TOKEN' };
  const freshConfig = { ...TEST_FRESH_CONFIG, apiKey: 'NEW-KEY' };

  for (const [id, config] of [[jiraConnectionId, jiraConfig], [freshConnectionId, freshConfig]] as const) {
    for (const confirmSiteChange of [undefined, false]) {
      const blocked = await f.call('PUT', `/api/connections/${id}`, { config, confirmSiteChange });
      assert.equal(blocked.statusCode, 409, blocked.body);
      assert.deepEqual(blocked.json(), unreadableSiteConflict);
    }
  }
  assert.deepEqual([...providers.jiraTokens(), ...providers.freshKeys()], []);
  assert.equal(rawConfig(f.db, jiraConnectionId), DAMAGED);
  assert.equal(rawConfig(f.db, freshConnectionId), KEY_MISSING);

  const jira = await f.call('PUT', `/api/connections/${jiraConnectionId}`, { config: jiraConfig, confirmSiteChange: true });
  assert.equal(jira.statusCode, 200, jira.body);
  const fresh = await f.call('PUT', `/api/connections/${freshConnectionId}`, { config: freshConfig, confirmSiteChange: true });
  assert.equal(fresh.statusCode, 200, fresh.body);
  assert.deepEqual(providers.jiraTokens(), ['NEW-TOKEN']);
  assert.deepEqual(providers.freshKeys(), ['NEW-KEY']);
  assert.deepEqual(f.db.getJiraConnectionConfig(jiraConnectionId), jiraConfig);
  assert.deepEqual(f.db.getFreshConnectionConfig(freshConnectionId), freshConfig);
  assert.equal(f.db.getSyncLinkByJiraKey(jiraConnectionId, 'ABC-1')?.id, 'link', 'the link stays on the connection');
});

test('an unreadable connection without synchronized records is replaced, renamed and tested with the submitted secret only', async t => {
  const f = await fixture(t);
  const providers = stubProviders(t);
  const jira = addJiraConnection(f.db, { name: 'Damaged Jira' });
  const fresh = addFreshConnection(f.db, { name: 'Locked Fresh' });
  storeRawConfig(f.db, jira, DAMAGED);
  storeRawConfig(f.db, fresh, KEY_MISSING);
  const jiraConfig = { baseUrl: 'https://b.atlassian.net', email: 'other@example.com', apiToken: 'NEW-TOKEN' };
  const freshConfig = { platform: 'freshdesk', domain: 'b.freshdesk.com', apiKey: 'NEW-KEY' };

  const jiraRes = await f.call('PUT', `/api/connections/${jira}`, { name: 'Repaired Jira', config: jiraConfig });
  assert.equal(jiraRes.statusCode, 200, jiraRes.body);
  const freshRes = await f.call('PUT', `/api/connections/${fresh}`, { config: freshConfig });
  assert.equal(freshRes.statusCode, 200, freshRes.body);
  assert.deepEqual(providers.jiraTokens(), ['NEW-TOKEN']);
  assert.deepEqual(providers.freshKeys(), ['NEW-KEY']);
  assert.doesNotMatch(jiraRes.body + freshRes.body, /NEW-TOKEN|NEW-KEY|SECRET/);

  const { connection: repairedJira, ...jiraRest } = jiraRes.json();
  assert.deepEqual(jiraRest, { success: true, user: { accountId: 'jira-bot-1' } });
  assert.deepEqual([repairedJira.name, repairedJira.unreadable, repairedJira.config],
    ['Repaired Jira', undefined, { baseUrl: jiraConfig.baseUrl, email: jiraConfig.email, serviceAccountId: 'jira-bot-1' }]);
  const { connection: repairedFresh, ...freshRest } = freshRes.json();
  assert.deepEqual(freshRest, { success: true, agent: { id: 42 } });
  assert.deepEqual([repairedFresh.name, repairedFresh.config], ['Locked Fresh', { platform: 'freshdesk', domain: 'b.freshdesk.com', serviceAgentId: 42 }]);

  assert.deepEqual(f.db.getJiraConnectionConfig(jira), { ...jiraConfig, serviceAccountId: 'jira-bot-1' });
  assert.deepEqual(f.db.getFreshConnectionConfig(fresh), { ...freshConfig, serviceAgentId: 42 });
  assert.deepEqual(f.db.getConnectionSummaries().map(c => c.name), ['Repaired Jira', 'Locked Fresh']);
  const listed = (await f.call('GET', '/api/connections')).json().connections;
  assert.deepEqual(listed.map((c: any) => c.unreadable ?? false), [false, false]);
});

test('an unreadable connection whose replacement fails verification stays unreadable and unrenamed', async t => {
  const f = await fixture(t);
  const logged = captureConsole(t);
  const jiraTest = t.mock.method(JiraClient.prototype, 'testConnection', async () => ({ success: false, error: 'Request failed with status code 401', status: 401 }));
  const freshTest = t.mock.method(FreshClient.prototype, 'testConnection', async () => ({ success: false, error: 'HTTP 401 Unauthorized' }));
  const resolve = t.mock.method(JiraClient, 'resolveCloudId', async () => { throw new Error('The site did not return a valid cloud ID'); });
  const jira = addJiraConnection(f.db, { name: 'Damaged Jira' });
  const fresh = addFreshConnection(f.db, { name: 'Locked Fresh' });
  storeRawConfig(f.db, jira, DAMAGED);
  storeRawConfig(f.db, fresh, KEY_MISSING);
  const jiraConfig = { baseUrl: TEST_JIRA_CONFIG.baseUrl, email: TEST_JIRA_CONFIG.email, apiToken: 'NEW-TOKEN' };

  const jiraRes = await f.call('PUT', `/api/connections/${jira}`, { name: 'Renamed', config: jiraConfig });
  assert.equal(jiraRes.statusCode, 400);
  assert.match(jiraRes.json().error, /^Connection failed: Request failed with status code 401/);
  const freshRes = await f.call('PUT', `/api/connections/${fresh}`, { name: 'Renamed', config: { ...TEST_FRESH_CONFIG, apiKey: 'NEW-KEY' } });
  assert.equal(freshRes.statusCode, 400);
  assert.deepEqual(freshRes.json(), { error: 'Connection failed: HTTP 401 Unauthorized' });
  // A scoped-token replacement whose cloud ID cannot be resolved is a 400 before the credential test.
  const gateway = await f.call('PUT', `/api/connections/${jira}`, { config: { ...jiraConfig, apiGateway: true } });
  assert.equal(gateway.statusCode, 400);
  assert.deepEqual(gateway.json(), { error: 'Could not resolve the Jira cloud ID: The site did not return a valid cloud ID' });
  assert.deepEqual([jiraTest.mock.callCount(), freshTest.mock.callCount(), resolve.mock.callCount()], [1, 1, 1]);

  assert.equal(rawConfig(f.db, jira), DAMAGED);
  assert.equal(rawConfig(f.db, fresh), KEY_MISSING);
  assert.deepEqual(f.db.getConnectionSummaries().map(c => c.name), ['Damaged Jira', 'Locked Fresh']);
  const listed = (await f.call('GET', '/api/connections')).json().connections;
  assert.deepEqual(listed.map((c: any) => c.unreadable), [true, true]);
  assert.doesNotMatch(jiraRes.body + freshRes.body + gateway.body + logged(), /SECRET|NEW-TOKEN|NEW-KEY/);
});

test('an unreadable connection repaired while its replacement is verified keeps the concurrent value; the replacement gets 409', async t => {
  const f = await fixture(t);
  const jira = addJiraConnection(f.db, { name: 'Damaged Jira' });
  storeRawConfig(f.db, jira, DAMAGED);
  const concurrentConfig = { ...TEST_JIRA_CONFIG, apiToken: 'CONCURRENT-TOKEN' };
  const verify = t.mock.method(JiraClient.prototype, 'testConnection', async () => {
    f.db.saveConnection({ id: jira, type: 'jira', name: 'Concurrent', config: concurrentConfig, createdAt: '', updatedAt: '' });
    return { success: true, user: { accountId: 'jira-bot-1' } };
  });

  const res = await f.call('PUT', `/api/connections/${jira}`, { name: 'Replacement', config: { ...TEST_JIRA_CONFIG, apiToken: 'NEW-TOKEN' } });
  assert.equal(verify.mock.callCount(), 1);
  assert.equal(res.statusCode, 409, res.body);
  assert.deepEqual(res.json(), { error: 'Connection was modified concurrently; retry the update' });
  assert.equal(f.db.getConnection(jira)?.name, 'Concurrent');
  assert.deepEqual(f.db.getJiraConnectionConfig(jira), concurrentConfig);
});

test('an unreadable connection that gets synchronized records or is deleted during verification is not replaced', async t => {
  const f = await fixture(t);
  const ids = addConnections(f.db);
  f.db.saveIntegration(baseRule('rule', ids));
  storeRawConfig(f.db, ids.jiraConnectionId, DAMAGED);
  const gone = addJiraConnection(f.db, { name: 'Gone' });
  storeRawConfig(f.db, gone, KEY_MISSING);
  t.mock.method(JiraClient.prototype, 'testConnection', async function (this: any) {
    // A link is created after the route's own check ran; the other connection is deleted meanwhile.
    if (this.config.apiToken === 'LINKED-TOKEN') {
      f.db.saveSyncLink({ id: 'race-link', integrationId: 'rule', jiraIssueId: '1', jiraIssueKey: 'ABC-1', freshTicketId: 1, lastSyncedAt: '' });
    } else {
      assert.deepEqual(f.db.deleteConnection(gone), { status: 'removed' });
    }
    return { success: true, user: { accountId: 'jira-bot-1' } };
  });

  const linked = await f.call('PUT', `/api/connections/${ids.jiraConnectionId}`, { config: { ...TEST_JIRA_CONFIG, apiToken: 'LINKED-TOKEN' } });
  assert.equal(linked.statusCode, 409, linked.body);
  assert.deepEqual(linked.json(), unreadableSiteConflict);
  assert.equal(rawConfig(f.db, ids.jiraConnectionId), DAMAGED);

  const deleted = await f.call('PUT', `/api/connections/${gone}`, { config: { ...TEST_JIRA_CONFIG, apiToken: 'GONE-TOKEN' } });
  assert.equal(deleted.statusCode, 404, deleted.body);
  assert.deepEqual(deleted.json(), { error: 'Connection not found' });
  assert.deepEqual(f.db.getConnectionSummaries().map(c => c.id), [ids.jiraConnectionId, ids.freshConnectionId]);
});

test('an unreadable Jira connection replaced with a scoped token stores the server-resolved cloud ID', async t => {
  const f = await fixture(t);
  const jiraTest = t.mock.method(JiraClient.prototype, 'testConnection', async () => ({ success: true, user: { accountId: 'sa-bot' } }));
  const resolve = t.mock.method(JiraClient, 'resolveCloudId', async () => 'cloud-1');
  const id = addJiraConnection(f.db);
  storeRawConfig(f.db, id, KEY_MISSING);

  const res = await f.call('PUT', `/api/connections/${id}`, {
    config: { baseUrl: 'https://a.atlassian.net', email: 'sa@serviceaccount.atlassian.com', apiToken: 'NEW-TOKEN', apiGateway: true, cloudId: 'injected' }
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(resolve.mock.calls.map(call => call.arguments[0]), ['https://a.atlassian.net']);
  assert.equal((jiraTest.mock.calls[0].this as any).apiBase, 'https://api.atlassian.com/ex/jira/cloud-1', 'the credential test used the gateway route');
  assert.deepEqual(f.db.getJiraConnectionConfig(id),
    { baseUrl: 'https://a.atlassian.net', email: 'sa@serviceaccount.atlassian.com', apiToken: 'NEW-TOKEN', serviceAccountId: 'sa-bot', cloudId: 'cloud-1' });
  assert.deepEqual(res.json().connection.config, { baseUrl: 'https://a.atlassian.net', email: 'sa@serviceaccount.atlassian.com', serviceAccountId: 'sa-bot', cloudId: 'cloud-1' });
});

// ---------------------------------------------------------------------------------------------
// API: integrations and their connections
// ---------------------------------------------------------------------------------------------

test('deleting a connection in use returns 409 naming the integrations', async t => {
  const f = await fixture(t);
  const ids = addConnections(f.db);
  assert.equal((await f.call('POST', '/api/integrations', ruleBody({ id: 'one', name: 'Orders', ...ids }))).statusCode, 200);
  assert.equal((await f.call('POST', '/api/integrations', ruleBody({ id: 'two', name: 'Billing', ...ids }))).statusCode, 200);
  const res = await f.call('DELETE', `/api/connections/${ids.jiraConnectionId}`);
  assert.equal(res.statusCode, 409);
  assert.match(res.json().error, /Orders/);
  assert.match(res.json().error, /Billing/);
  assert.deepEqual(res.json().usedBy.map((item: any) => item.name).sort(), ['Billing', 'Orders']);
  assert.ok(f.db.getConnection(ids.jiraConnectionId));
  const listed = (await f.call('GET', '/api/connections?type=jira')).json().connections[0];
  assert.deepEqual(listed.usedBy.map((item: any) => item.id).sort(), ['one', 'two']);

  f.db.deleteIntegration('one');
  f.db.deleteIntegration('two');
  assert.equal((await f.call('DELETE', `/api/connections/${ids.jiraConnectionId}`)).statusCode, 200);
});

/** Queue jobs of a rule in both directions: `statuses` holds the final status of each. */
function addJobs(db: AppDatabase, integrationId: string, statuses: string[]) {
  statuses.forEach((status, i) => {
    const id = `${integrationId}-${status}-${i}`;
    const record = i % 2 ? { direction: 'FRESH_TO_JIRA', freshTicketId: 100 + i } : { direction: 'JIRA_TO_FRESH', jiraKey: `ABC-${100 + i}` };
    db.pushQueueJob({ id, type: 'POLL_SYNC', payload: { integrationId, ...record }, maxAttempts: 5 });
    (db as any).db.prepare('UPDATE queue_jobs SET status = ? WHERE id = ?').run(status, id);
  });
}
const addPairs = (db: AppDatabase, integrationId: string, from: number, count: number) => {
  for (let n = from; n < from + count; n++) db.saveSyncLink({ id: `link-${n}`, integrationId, jiraIssueId: String(n), jiraIssueKey: `ABC-${n}`, freshTicketId: n, lastSyncedAt: '' });
};

test('connection dependencies: an enabled and a disabled rule with their pairs and jobs, each counted once and as the opened lists count them (JFSHD-178)', async t => {
  const f = await fixture(t);
  const ids = addConnections(f.db);
  const other = { jiraConnectionId: addJiraConnection(f.db, { name: 'Other', config: { baseUrl: 'https://other.atlassian.net' } }), freshConnectionId: ids.freshConnectionId };
  f.db.saveIntegration(baseRule('on', ids));
  f.db.saveIntegration({ ...baseRule('off', ids), enabled: false, direction: 'JIRA_TO_FRESH' });
  f.db.saveIntegration(baseRule('elsewhere', other));
  pinRuleOrder(f.db);
  addPairs(f.db, 'on', 1, 3);
  addPairs(f.db, 'off', 10, 2);
  addPairs(f.db, 'elsewhere', 20, 1);
  addJobs(f.db, 'on', ['PENDING', 'PENDING', 'PROCESSING', 'FAILED', 'COMPLETED']);
  addJobs(f.db, 'off', ['FAILED', 'FAILED']);
  addJobs(f.db, 'elsewhere', ['PENDING']);

  const changes = () => ((f.db as any).db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
  const before = changes();
  const res = await f.call('GET', `/api/connections/${ids.jiraConnectionId}/dependencies`);
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(changes(), before, 'reading writes nothing');
  const { generatedAt, ...body } = res.json();
  assert.ok(Math.abs(Date.now() - Date.parse(generatedAt)) < 60_000);
  const on = { id: 'on', name: 'on', enabled: true, direction: 'BIDIRECTIONAL', links: 3, jobs: { pending: 2, processing: 1, failed: 1 } };
  const off = { id: 'off', name: 'off', enabled: false, direction: 'JIRA_TO_FRESH', links: 2, jobs: { pending: 0, processing: 0, failed: 2 } };
  assert.deepEqual(body, { connectionId: ids.jiraConnectionId, rules: [on, off], sameSite: [] });
  for (const rule of body.rules) {
    assert.equal(f.db.listSyncLinks({ integrationId: rule.id, limit: 1, offset: 0 }).total, rule.links);
    for (const status of ['pending', 'processing', 'failed'] as const) {
      assert.equal(f.db.listQueueJobs(status.toUpperCase(), 1, 0, { integrationId: rule.id }).total, rule.jobs[status], `${rule.id} ${status}`);
    }
  }
  const fresh = (await f.call('GET', `/api/connections/${ids.freshConnectionId}/dependencies`)).json();
  assert.deepEqual(fresh.rules.map((rule: any) => rule.id).sort(), ['elsewhere', 'off', 'on']);
  assert.equal((await f.call('GET', '/api/connections/missing/dependencies')).statusCode, 404);
});

test('connection dependencies: direct ones by id apart from other connections to the same site; equal names on other sites are not listed (JFSHD-178)', async t => {
  const f = await fixture(t);
  const freshConnectionId = addFreshConnection(f.db);
  const main = addJiraConnection(f.db, { name: 'Prod', config: { baseUrl: 'https://a.atlassian.net' } });
  const sibling = addJiraConnection(f.db, { name: 'Prod', config: { baseUrl: 'https://A.atlassian.net/' } });
  addJiraConnection(f.db, { name: 'Prod', config: { baseUrl: 'https://b.atlassian.net' } });
  const damaged = addJiraConnection(f.db, { name: 'Damaged' });
  f.db.saveIntegration({ ...baseRule('sibling-rule', { jiraConnectionId: sibling, freshConnectionId }), name: 'Same name' });
  addPairs(f.db, 'sibling-rule', 1, 2);
  storeRawConfig(f.db, damaged, DAMAGED);

  const empty = (await f.call('GET', `/api/connections/${main}/dependencies`)).json();
  assert.deepEqual(empty.rules, [], 'a rule of a sibling connection is no direct dependency');
  assert.deepEqual(empty.sameSite, [
    { id: sibling, name: 'Prod', siteUnknown: false, usedBy: [{ id: 'sibling-rule', name: 'Same name' }] },
    { id: damaged, name: 'Damaged', siteUnknown: true, usedBy: [] }
  ]);
});

test('connection dependencies of what cannot be read: exact counts from plain columns, an unknown site as null, no stored text (JFSHD-178)', async t => {
  const f = await fixture(t);
  const ids = addConnections(f.db);
  addJiraConnection(f.db, { name: 'Same site' });
  f.db.saveIntegration(baseRule('good', ids));
  f.db.saveIntegration(baseRule('broken', ids));
  pinRuleOrder(f.db);
  addPairs(f.db, 'broken', 1, 2);
  addJobs(f.db, 'broken', ['PENDING']);
  (f.db as any).db.prepare("UPDATE integrations SET field_mappings = '{\"x\":SECRET-FIELD' WHERE id = 'broken'").run();
  for (const stored of [DAMAGED, KEY_MISSING]) {
    storeRawConfig(f.db, ids.jiraConnectionId, stored);
    const res = await f.call('GET', `/api/connections/${ids.jiraConnectionId}/dependencies`);
    assert.equal(res.statusCode, 200, res.body);
    assert.doesNotMatch(res.body, /SECRET|enc:v1/);
    assert.equal(res.json().sameSite, null, 'not an empty list');
    assert.deepEqual(res.json().rules, [
      { id: 'good', name: 'good', enabled: true, direction: 'BIDIRECTIONAL', links: 0, jobs: { pending: 0, processing: 0, failed: 0 } },
      { id: 'broken', name: 'broken', enabled: true, direction: 'BIDIRECTIONAL', unreadable: true, links: 2, jobs: { pending: 1, processing: 0, failed: 0 } }
    ]);
  }
});

test('a rule created after the dependencies were read is named by the refusal of a delete and of a site change (JFSHD-178)', async t => {
  const f = await fixture(t);
  const ids = addConnections(f.db);
  const url = `/api/connections/${ids.jiraConnectionId}`;
  assert.deepEqual((await f.call('GET', `${url}/dependencies`)).json().rules, []);
  // The rule and its first pair appear while the new credentials are tested, after the first check of the site change.
  const verify = t.mock.method(JiraClient.prototype, 'testConnection', async () => {
    f.db.saveIntegration({ ...baseRule('late', ids), name: 'Late rule' });
    addPairs(f.db, 'late', 1, 1);
    return { success: true, user: { accountId: 'jira-bot-1' } };
  });
  const config = { baseUrl: 'https://moved.atlassian.net', email: TEST_JIRA_CONFIG.email, apiToken: 'NEW-TOKEN' };
  const moved = await f.call('PUT', url, { config });
  assert.equal(verify.mock.callCount(), 1);
  assert.equal(moved.statusCode, 409, moved.body);
  assert.deepEqual(moved.json(), { ...siteChangeConflict, usedBy: [{ id: 'late', name: 'Late rule' }] });
  const removed = await f.call('DELETE', url);
  assert.equal(removed.statusCode, 409);
  assert.deepEqual(removed.json(), { error: 'Connection is used by integrations: Late rule', usedBy: [{ id: 'late', name: 'Late rule' }] });
  assert.equal(f.db.getJiraConnectionConfig(ids.jiraConnectionId)!.baseUrl, TEST_JIRA_CONFIG.baseUrl);
});

test('integration connections are validated: type, existence, enabled requirement and links', async t => {
  const f = await fixture(t);
  const ids = addConnections(f.db);
  const post = (payload: unknown) => f.call('POST', '/api/integrations', payload);

  // Wrong type or unknown id.
  assert.equal((await post(ruleBody({ jiraConnectionId: ids.freshConnectionId, freshConnectionId: ids.freshConnectionId }))).statusCode, 400);
  assert.equal((await post(ruleBody({ jiraConnectionId: ids.jiraConnectionId, freshConnectionId: ids.jiraConnectionId }))).statusCode, 400);
  assert.equal((await post(ruleBody({ jiraConnectionId: 'missing', freshConnectionId: ids.freshConnectionId }))).statusCode, 400);
  assert.equal(f.db.getIntegration('rule'), null);

  // An enabled integration needs both connections; a disabled one may have none or one.
  const unassigned = await post(ruleBody());
  assert.equal(unassigned.statusCode, 400);
  assert.match(unassigned.json().error, /requires both a Jira connection and a Freshworks connection/);
  assert.equal((await post(ruleBody({ jiraConnectionId: ids.jiraConnectionId }))).statusCode, 400);
  assert.equal((await post(ruleBody({ enabled: false }))).statusCode, 200);
  assert.equal((await post(ruleBody({ enabled: false, jiraConnectionId: ids.jiraConnectionId }))).statusCode, 200);
  assert.equal((await post(ruleBody({ enabled: true, ...ids }))).statusCode, 200);
  const stored = f.db.getIntegration('rule')!;
  assert.deepEqual([stored.jiraConnectionId, stored.freshConnectionId], [ids.jiraConnectionId, ids.freshConnectionId]);
  assert.deepEqual((await f.call('GET', '/api/integrations/rule')).json().jiraConnectionId, ids.jiraConnectionId);

  // Without links the connections can change; with links they cannot.
  const otherJira = addJiraConnection(f.db, { name: 'Other Jira' });
  assert.equal((await post(ruleBody({ jiraConnectionId: otherJira, freshConnectionId: ids.freshConnectionId }))).statusCode, 200);
  f.db.saveSyncLink({ id: 'link', integrationId: 'rule', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 1, lastSyncedAt: '' });
  const blocked = await post(ruleBody({ jiraConnectionId: ids.jiraConnectionId, freshConnectionId: ids.freshConnectionId }));
  assert.equal(blocked.statusCode, 409);
  assert.match(blocked.json().error, /cannot be changed/);
  assert.equal((await post(ruleBody({ jiraConnectionId: null, freshConnectionId: ids.freshConnectionId, enabled: false }))).statusCode, 409);
  assert.equal(f.db.getIntegration('rule')!.jiraConnectionId, otherJira);
  // Saving the same connections (or omitting them) is not a change.
  assert.equal((await post(ruleBody({ name: 'Renamed' }))).statusCode, 200);
  assert.equal((await post(ruleBody({ jiraConnectionId: otherJira, freshConnectionId: ids.freshConnectionId, name: 'Again' }))).statusCode, 200);
});

test('an open creation intent blocks moving a connection until the intent is rejected', async t => {
  const f = await fixture(t);
  const ids = addConnections(f.db);
  f.db.saveIntegration(baseRule('rule', ids));
  const otherJira = addJiraConnection(f.db);
  const move = ruleBody({ ...ids, jiraConnectionId: otherJira });
  f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'rule', ids.jiraConnectionId);

  const blocked = await f.call('POST', '/api/integrations', move);
  assert.equal(blocked.statusCode, 409);
  assert.equal(blocked.json().error, 'The connections of an integration with unresolved creation intents cannot be changed; resolve or reject them first');
  assert.equal(f.db.getIntegration('rule')!.jiraConnectionId, ids.jiraConnectionId);

  f.db.setCreationIntentRejected('JIRA_TO_FRESH', 'P-1', true, ids.jiraConnectionId);
  assert.equal((await f.call('POST', '/api/integrations', move)).statusCode, 200);
  assert.equal(f.db.getIntegration('rule')!.jiraConnectionId, otherJira);
});

test('a running migration or processing sync job blocks moving a connection until the work finishes', async t => {
  const f = await fixture(t);
  const ids = addConnections(f.db);
  f.db.saveIntegration(baseRule('rule', ids));
  const otherJira = addJiraConnection(f.db);
  const move = ruleBody({ ...ids, jiraConnectionId: otherJira });

  f.db.createMigrationTask({ id: 'migration', integrationId: 'rule', direction: 'JIRA_TO_FRESH', totalItems: 0, processedItems: 0,
    successItems: 0, failedItems: 0, status: 'RUNNING', createdAt: '', updatedAt: '' });
  const duringMigration = await f.call('POST', '/api/integrations', move);
  assert.equal(duringMigration.statusCode, 409);
  assert.equal(duringMigration.json().error, busyConnectionError);
  assert.equal(f.db.getIntegration('rule')!.jiraConnectionId, ids.jiraConnectionId);
  f.db.updateMigrationProgress('migration', { status: 'COMPLETED' });

  const jobId = claimIntegrationJob(f.db, 'rule');
  const duringJob = await f.call('POST', '/api/integrations', move);
  assert.equal(duringJob.statusCode, 409);
  assert.equal(duringJob.json().error, busyConnectionError);
  assert.equal(f.db.getIntegration('rule')!.jiraConnectionId, ids.jiraConnectionId);
  f.db.completeJob(jobId);

  assert.equal((await f.call('POST', '/api/integrations', move)).statusCode, 200);
  assert.equal(f.db.getIntegration('rule')!.jiraConnectionId, otherJira);
});

test('first connection assignment is blocked during a sync job and allowed with an open legacy intent', async t => {
  const f = await fixture(t);
  const ids = addConnections(f.db);
  f.db.saveIntegration(legacyRule('rule'));
  const assign = ruleBody({ ...ids, enabled: false });

  const jobId = claimIntegrationJob(f.db, 'rule');
  const blocked = await f.call('POST', '/api/integrations', assign);
  assert.equal(blocked.statusCode, 409);
  assert.equal(blocked.json().error, busyConnectionError);
  const unassigned = f.db.getIntegration('rule')!;
  assert.deepEqual([unassigned.jiraConnectionId, unassigned.freshConnectionId], [null, null]);
  f.db.completeJob(jobId);

  f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'rule', '');
  assert.equal((await f.call('POST', '/api/integrations', assign)).statusCode, 200);
  const stored = f.db.getIntegration('rule')!;
  assert.deepEqual([stored.jiraConnectionId, stored.freshConnectionId], [ids.jiraConnectionId, ids.freshConnectionId]);
});

test('an integration can be renamed while busy and holding an open creation intent', async t => {
  const f = await fixture(t);
  const ids = addConnections(f.db);
  f.db.saveIntegration(baseRule('rule', ids));
  f.db.beginCreationIntent('JIRA_TO_FRESH', 'P-1', 'rule', ids.jiraConnectionId);
  claimIntegrationJob(f.db, 'rule');

  const renamed = await f.call('POST', '/api/integrations', ruleBody({ ...ids, name: 'Renamed' }));
  assert.equal(renamed.statusCode, 200);
  const stored = f.db.getIntegration('rule')!;
  assert.equal(stored.name, 'Renamed');
  assert.deepEqual([stored.jiraConnectionId, stored.freshConnectionId], [ids.jiraConnectionId, ids.freshConnectionId]);
});

test('the Freshworks ticket type is checked against the chosen connection platform', async t => {
  const f = await fixture(t);
  const jiraConnectionId = addJiraConnection(f.db);
  const desk = addFreshConnection(f.db, { config: { platform: 'freshdesk', domain: 'a.freshdesk.com' } });
  const service = addFreshConnection(f.db, { config: { platform: 'freshservice' } });
  const body = (freshConnectionId: string) => ruleBody({ jiraConnectionId, freshConnectionId, freshTicketType: 'Service Request' });
  assert.equal((await f.call('POST', '/api/integrations', body(desk))).statusCode, 200);
  const rejected = await f.call('POST', '/api/integrations', body(service));
  assert.equal(rejected.statusCode, 400);
  assert.match(rejected.json().error, /catalog/i);
});

test('an enabled rule on a Freshdesk connection cannot have sub-task sync or a Freshworks department; a disabled rule, Freshservice and a plain rule can', async t => {
  const f = await fixture(t);
  const jiraConnectionId = addJiraConnection(f.db);
  const desk = addFreshConnection(f.db, { config: { platform: 'freshdesk', domain: 'a.freshdesk.com' } });
  const service = addFreshConnection(f.db, { config: { platform: 'freshservice' } });
  const body = (freshConnectionId: string, over: Record<string, unknown>) => ruleBody({ jiraConnectionId, freshConnectionId, ...over });
  const post = (payload: unknown) => f.call('POST', '/api/integrations', payload);
  const subtasks = { subtaskSync: { enabled: true } };
  const department = { freshDepartmentId: 7 };

  for (const [options, message] of [[subtasks, 'Freshdesk has no ticket tasks; turn off sub-task sync for this rule'],
    [department, 'Freshdesk has no departments; clear the Freshworks department of this rule']] as const) {
    const refused = await post(body(desk, options));
    assert.equal(refused.statusCode, 400, refused.body);
    assert.equal(refused.json().error, message);
    assert.equal((await post(body(desk, { ...options, direction: 'FRESH_TO_JIRA' }))).statusCode, 400, 'in any direction');
    assert.equal((await post(body(service, options))).statusCode, 200, 'Freshservice has both');
    assert.equal((await post(body(desk, { ...options, enabled: false }))).statusCode, 200, 'a disabled rule can keep them');
  }
  assert.equal((await post(body(desk, {}))).statusCode, 200);
  assert.equal((await post(body(desk, { subtaskSync: { enabled: false } }))).statusCode, 200);
});

test('an enabled rule on a Freshservice connection cannot have a company or product; Freshdesk stores both and a save without them clears them', async t => {
  const f = await fixture(t);
  const jiraConnectionId = addJiraConnection(f.db);
  const desk = addFreshConnection(f.db, { config: { platform: 'freshdesk', domain: 'a.freshdesk.com' } });
  const service = addFreshConnection(f.db, { config: { platform: 'freshservice' } });
  const post = (freshConnectionId: string, over: Record<string, unknown>) => f.call('POST', '/api/integrations', ruleBody({ jiraConnectionId, freshConnectionId, ...over }));
  for (const options of [{ freshCompanyId: 10000180801 }, { freshProductId: 10000021184 }]) {
    const refused = await post(service, options);
    assert.equal(refused.statusCode, 400, refused.body);
    assert.equal(refused.json().error, 'Freshservice tickets have no company or product; clear the Freshdesk company and product of this rule');
    assert.equal((await post(service, { ...options, enabled: false })).statusCode, 200, 'a disabled rule can keep them');
  }
  const saved = await post(desk, { freshCompanyId: 10000180801, freshProductId: 10000021184 });
  assert.equal(saved.statusCode, 200, saved.body);
  const id = saved.json().integration.id;
  const stored = f.db.getIntegration(id)!;
  assert.deepEqual([stored.freshCompanyId, stored.freshProductId], [10000180801, 10000021184]);
  // The rule editor sends '' for None.
  assert.equal((await post(desk, { id, freshCompanyId: '', freshProductId: '' })).statusCode, 200);
  const cleared = f.db.getIntegration(id)!;
  assert.deepEqual([cleared.freshCompanyId, cleared.freshProductId], [undefined, undefined]);
  assert.equal((await post(desk, { freshCompanyId: 'Acme' })).statusCode, 400, 'an id, not a name');
});

test('a rule stores a Freshservice workspace, reads it back, clears it with null or an empty string, and refuses 0, a negative number and text (JFSHD-190)', async t => {
  const f = await fixture(t);
  const jiraConnectionId = addJiraConnection(f.db);
  const freshConnectionId = addFreshConnection(f.db, { config: { platform: 'freshservice' } });
  const post = (over: Record<string, unknown>) => f.call('POST', '/api/integrations', ruleBody({ jiraConnectionId, freshConnectionId, ...over }));
  const saved = await post({ freshWorkspaceId: 3 });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().integration.freshWorkspaceId, 3);
  const id = saved.json().integration.id;
  assert.equal(f.db.getIntegration(id)!.freshWorkspaceId, 3);
  const listed = (await f.call('GET', '/api/integrations')).json().integrations.find((rule: any) => rule.id === id);
  assert.equal(listed.freshWorkspaceId, 3, 'the list reads it back');
  // The id is accepted as text of digits too, like the other Freshworks ids.
  assert.equal((await post({ id, freshWorkspaceId: '4' })).statusCode, 200);
  assert.equal(f.db.getIntegration(id)!.freshWorkspaceId, 4);

  for (const cleared of [null, '']) {
    assert.equal((await post({ id, freshWorkspaceId: 3 })).statusCode, 200);
    assert.equal((await post({ id, freshWorkspaceId: cleared })).statusCode, 200, JSON.stringify(cleared));
    assert.equal(f.db.getIntegration(id)!.freshWorkspaceId, undefined, JSON.stringify(cleared));
  }
  assert.equal((await post({ id, freshWorkspaceId: 3 })).statusCode, 200);
  assert.equal((await post({ id })).statusCode, 200);
  assert.equal(f.db.getIntegration(id)!.freshWorkspaceId, undefined, 'a save without one clears it, as for the group');

  for (const bad of [0, -1, 'IT', 1.5]) {
    const refused = await post({ id, freshWorkspaceId: bad });
    assert.equal(refused.statusCode, 400, JSON.stringify(bad));
  }
  assert.equal(f.db.getIntegration(id)!.freshWorkspaceId, undefined, 'a refused save changes nothing');
});

test('an enabled rule on a Freshdesk connection cannot have a Freshservice workspace; a disabled one can keep it (JFSHD-190)', async t => {
  const f = await fixture(t);
  const jiraConnectionId = addJiraConnection(f.db);
  const desk = addFreshConnection(f.db, { config: { platform: 'freshdesk', domain: 'a.freshdesk.com' } });
  const service = addFreshConnection(f.db, { config: { platform: 'freshservice' } });
  const post = (freshConnectionId: string, over: Record<string, unknown>) => f.call('POST', '/api/integrations', ruleBody({ jiraConnectionId, freshConnectionId, freshWorkspaceId: 3, ...over }));
  const refused = await post(desk, {});
  assert.equal(refused.statusCode, 400, refused.body);
  assert.equal(refused.json().error, 'Freshdesk has no workspaces; clear the Freshservice workspace of this rule');
  assert.equal((await post(desk, { direction: 'FRESH_TO_JIRA' })).statusCode, 400, 'in any direction');
  assert.equal((await post(desk, { enabled: false })).statusCode, 200, 'a disabled rule can keep it');
  assert.equal((await post(service, {})).statusCode, 200, 'Freshservice has workspaces');
});

test('GET /api/fresh/metadata with workspaceId reads the fields and groups of that workspace only, and answers the workspaces (JFSHD-190)', async t => {
  const f = await fixture(t);
  const ids = addConnections(f.db);
  const fields = t.mock.method(FreshClient.prototype, 'getTicketFields', async () => []);
  const groups = t.mock.method(FreshClient.prototype, 'getGroups', async () => ({ items: [], truncated: false }));
  const agents = t.mock.method(FreshClient.prototype, 'getAgents', async () => ({ items: [], truncated: false }));
  const departments = t.mock.method(FreshClient.prototype, 'getDepartments', async () => ({ items: [], truncated: false }));
  const workspaces = t.mock.method(FreshClient.prototype, 'getWorkspaces', async () => ({ items: [{ id: 2, name: 'IT', primary: true }, { id: 3, name: 'HR', primary: false }], truncated: false }));
  const args = (mocked: { mock: { calls: Array<{ arguments: unknown[] }> } }) => mocked.mock.calls.map(call => call.arguments);

  const scoped = await f.call('GET', `/api/fresh/metadata?connectionId=${ids.freshConnectionId}&workspaceId=3`);
  assert.equal(scoped.statusCode, 200, scoped.body);
  assert.deepEqual(scoped.json().workspaces, [{ id: 2, name: 'IT', primary: true }, { id: 3, name: 'HR', primary: false }]);
  assert.deepEqual([args(fields), args(groups)], [[[3]], [[3]]]);
  assert.deepEqual([args(agents), args(departments), args(workspaces)], [[[]], [[]], [[]]], 'agents, departments and workspaces belong to the account');

  await f.call('GET', `/api/fresh/metadata?connectionId=${ids.freshConnectionId}`);
  assert.deepEqual([args(fields)[1], args(groups)[1]], [[undefined], [undefined]], 'without it the primary workspace is read');
  await f.call('GET', `/api/fresh/metadata?connectionId=${ids.freshConnectionId}&workspaceId=`);
  assert.deepEqual(args(fields)[2], [undefined], 'an empty value means none');
});

test('GET /api/fresh/metadata refuses a bad workspaceId with 400 before any provider request (JFSHD-190)', async t => {
  const f = await fixture(t);
  const ids = addConnections(f.db);
  const calls = [FreshClient.prototype.getTicketFields, FreshClient.prototype.getGroups, FreshClient.prototype.getAgents,
    FreshClient.prototype.getDepartments, FreshClient.prototype.getCompanies, FreshClient.prototype.getWorkspaces]
    .map(method => t.mock.method(FreshClient.prototype, method.name as 'getTicketFields', (async () => assert.fail('no provider request') as never) as never));
  for (const bad of ['0', '-1', 'IT', '1.5']) {
    const res = await f.call('GET', `/api/fresh/metadata?connectionId=${ids.freshConnectionId}&workspaceId=${bad}`);
    assert.equal(res.statusCode, 400, bad);
    assert.deepEqual(res.json(), { error: 'workspaceId must be a positive integer' }, bad);
  }
  assert.deepEqual(calls.map(call => call.mock.callCount()), [0, 0, 0, 0, 0, 0]);
});

test('auto-map reads the field catalogue of the Freshservice workspace it is given (JFSHD-190)', async t => {
  const f = await fixture(t);
  const jiraConnectionId = addJiraConnection(f.db);
  const freshConnectionId = addFreshConnection(f.db);
  t.mock.method(JiraClient.prototype, 'getProjectFieldsAndStatuses', async () => ({ issueTypes: [{ id: '1', name: 'Incident' }], statuses: [], priorities: [] }));
  t.mock.method(JiraClient.prototype, 'getCreateMetaFields', async () => ({ items: [], truncated: false }));
  const fields = t.mock.method(FreshClient.prototype, 'getTicketFields', async () => []);
  const base = { jiraConnectionId, freshConnectionId, jiraProjectKey: 'P', jiraIssueType: 'Incident', direction: 'BIDIRECTIONAL' };
  assert.equal((await f.call('POST', '/api/integrations/auto-map', { ...base, freshWorkspaceId: 3 })).statusCode, 200);
  assert.equal((await f.call('POST', '/api/integrations/auto-map', base)).statusCode, 200);
  assert.equal((await f.call('POST', '/api/integrations/auto-map', { ...base, freshWorkspaceId: '' })).statusCode, 200);
  assert.deepEqual(fields.mock.calls.map(call => call.arguments), [[3], [undefined], [undefined]]);
  assert.equal((await f.call('POST', '/api/integrations/auto-map', { ...base, freshWorkspaceId: 0 })).statusCode, 400);
  assert.equal(fields.mock.callCount(), 3);
});

test('a Freshworks connection must use the platform its domain belongs to (create and update)', async t => {
  const f = await fixture(t);
  stubProviders(t);
  const mismatches: Array<[string, string, string]> = [
    ['freshservice', 'a.freshdesk.com', 'This domain is a Freshdesk account; choose the Freshdesk platform'],
    ['freshdesk', 'a.freshservice.com', 'This domain is a Freshservice account; choose the Freshservice platform'],
    ['freshservice', 'https://A.FreshDesk.com/a/tickets', 'This domain is a Freshdesk account; choose the Freshdesk platform']
  ];
  const id = addFreshConnection(f.db);
  for (const [platform, domain, message] of mismatches) {
    const config = { platform, domain, apiKey: 'SECRET-FRESH-KEY' };
    for (const res of [await f.call('POST', '/api/connections', freshBody(config)), await f.call('PUT', `/api/connections/${id}`, { config })]) {
      assert.equal(res.statusCode, 400, res.body);
      assert.deepEqual(res.json().details.fields, { 'config.platform': [message] });
      assert.doesNotMatch(res.body, /SECRET-FRESH-KEY/);
    }
  }
  assert.equal(f.db.listConnections().filter(c => c.type === 'fresh').length, 1, 'nothing was created');
  assert.deepEqual(f.db.getFreshConnectionConfig(id), TEST_FRESH_CONFIG);

  for (const [platform, domain] of [['freshdesk', 'b.freshdesk.com'], ['freshservice', 'b.freshservice.com']]) {
    assert.equal((await f.call('POST', '/api/connections', freshBody({ platform, domain }))).statusCode, 201, `${platform} ${domain}`);
    assert.equal((await f.call('PUT', `/api/connections/${id}`, { config: { platform, domain, apiKey: 'NEW-KEY' } })).statusCode, 200, `${platform} ${domain}`);
  }
  // An API client that omits the platform for a Freshdesk domain gets the refusal instead of a silently wrong platform.
  const omitted = await f.call('POST', '/api/connections', { type: 'fresh', name: 'No platform', config: { domain: 'c.freshdesk.com', apiKey: 'K' } });
  assert.equal(omitted.statusCode, 400);
  assert.ok(omitted.json().details.fields['config.platform']?.length);
});

test('a custom Freshworks host is accepted with either platform when custom hosts are allowed', async t => {
  const f = await fixture(t);
  stubProviders(t);
  const prior = process.env.ALLOW_CUSTOM_PROVIDER_HOSTS;
  process.env.ALLOW_CUSTOM_PROVIDER_HOSTS = 'true';
  t.after(() => { if (prior === undefined) delete process.env.ALLOW_CUSTOM_PROVIDER_HOSTS; else process.env.ALLOW_CUSTOM_PROVIDER_HOSTS = prior; });
  for (const platform of ['freshservice', 'freshdesk']) {
    const res = await f.call('POST', '/api/connections', freshBody({ platform, domain: 'helpdesk.example.internal' }));
    assert.equal(res.statusCode, 201, res.body);
  }
});

test('a platform-only change, possible only on a custom host, needs the API key again and a confirmation for a linked connection', async t => {
  const f = await fixture(t);
  stubProviders(t);
  const prior = process.env.ALLOW_CUSTOM_PROVIDER_HOSTS;
  process.env.ALLOW_CUSTOM_PROVIDER_HOSTS = 'true';
  t.after(() => { if (prior === undefined) delete process.env.ALLOW_CUSTOM_PROVIDER_HOSTS; else process.env.ALLOW_CUSTOM_PROVIDER_HOSTS = prior; });
  const { freshConnectionId } = addLinkedConnections(f.db);
  const url = `/api/connections/${freshConnectionId}`;
  const domain = 'helpdesk.example.internal';
  const moved = await f.call('PUT', url, { config: { platform: 'freshservice', domain, apiKey: 'KEY-1' }, confirmSiteChange: true });
  assert.equal(moved.statusCode, 200, moved.body);
  const stored = () => { const { platform, domain: host } = f.db.getFreshConnectionConfig(freshConnectionId)!; return { platform, domain: host }; };

  // The platform is part of the credential target: the stored key is not sent to the other product's API.
  const keyless = await f.call('PUT', url, { config: { platform: 'freshdesk', domain, apiKey: '' }, confirmSiteChange: true });
  assert.equal(keyless.statusCode, 400, keyless.body);
  assert.ok(keyless.json().details.fields['config.apiKey']?.length);
  // The platform is part of the site: the same host as another product is another site for the linked records.
  const blocked = await f.call('PUT', url, { config: { platform: 'freshdesk', domain, apiKey: 'KEY-2' } });
  assert.equal(blocked.statusCode, 409, blocked.body);
  assert.deepEqual(blocked.json(), siteChangeConflict);
  assert.deepEqual(stored(), { platform: 'freshservice', domain });

  const confirmed = await f.call('PUT', url, { config: { platform: 'freshdesk', domain, apiKey: 'KEY-2' }, confirmSiteChange: true });
  assert.equal(confirmed.statusCode, 200, confirmed.body);
  assert.deepEqual(stored(), { platform: 'freshdesk', domain });
});

test('assigning connections to a legacy integration backfills its links; a colliding link is refused with 409', async t => {
  const f = await fixture(t);
  f.db.saveIntegration(legacyRule('legacy'));
  f.db.saveSyncLink({ id: 'link', integrationId: 'legacy', jiraIssueId: '1', jiraIssueKey: 'P-1', freshTicketId: 1, lastSyncedAt: '' });
  assert.ok(f.db.getSyncLinkByJiraKey('', 'P-1'), 'legacy links carry the empty connection id');
  const ids = addConnections(f.db);
  const assigned = await f.call('POST', '/api/integrations', ruleBody({ id: 'legacy', name: 'Legacy', ...ids }));
  assert.equal(assigned.statusCode, 200);
  assert.equal(f.db.getSyncLinkByJiraKey('', 'P-1'), null);
  assert.equal(f.db.getSyncLinkByJiraKey(ids.jiraConnectionId, 'P-1')!.id, 'link');
  assert.equal(f.db.getSyncLinkByFreshId(ids.freshConnectionId, 1)!.id, 'link');

  // Another integration already holds P-2 on the same Jira connection, so a legacy P-2 cannot move there.
  f.db.saveIntegration(legacyRule('old'));
  f.db.saveSyncLink({ id: 'old-link', integrationId: 'old', jiraIssueId: '2', jiraIssueKey: 'P-2', freshTicketId: 2, lastSyncedAt: '' });
  const other = addFreshConnection(f.db);
  assert.equal((await f.call('POST', '/api/integrations', ruleBody({ id: 'newer', name: 'Newer', jiraConnectionId: ids.jiraConnectionId, freshConnectionId: other }))).statusCode, 200);
  f.db.saveSyncLink({ id: 'new-link', integrationId: 'newer', jiraIssueId: '2', jiraIssueKey: 'P-2', freshTicketId: 20, lastSyncedAt: '' });
  const conflict = await f.call('POST', '/api/integrations', ruleBody({ id: 'old', name: 'Old', jiraConnectionId: ids.jiraConnectionId, freshConnectionId: other }));
  assert.equal(conflict.statusCode, 409);
  assert.equal(f.db.getIntegration('old')!.jiraConnectionId, null, 'nothing is saved');
  assert.ok(f.db.getSyncLinkByJiraKey('', 'P-2'));
  assert.throws(() => f.db.saveIntegration({ ...f.db.getIntegration('old')!, jiraConnectionId: ids.jiraConnectionId, freshConnectionId: other }), LegacyLinkConflictError);
});

test('a rule with an unreadable connection saves disabled, and an enabled save is refused with 409 (JFSHD-142)', async t => {
  const f = await fixture(t);
  const logged = captureConsole(t);
  const post = (payload: unknown) => f.call('POST', '/api/integrations', payload);
  const bodies: string[] = [];

  for (const [type, stored, reason] of [['jira', DAMAGED, 'DAMAGED'], ['fresh', KEY_MISSING, 'KEY_MISSING']] as const) {
    const ids = addConnections(f.db);
    const unreadableId = type === 'jira' ? ids.jiraConnectionId : ids.freshConnectionId;
    storeRawConfig(f.db, unreadableId, stored);
    const id = `rule-${type}`;

    const enabled = await post(ruleBody({ id, ...ids }));
    assert.equal(enabled.statusCode, 409, enabled.body);
    assert.deepEqual(enabled.json(), { error: `The rule cannot be saved enabled: ${unreadableError(type, type === 'jira' ? 'Jira' : 'Freshworks', unreadableId, reason)}` });
    assert.equal(f.db.getIntegration(id), null, 'nothing is saved');

    const disabled = await post(ruleBody({ id, ...ids, enabled: false }));
    assert.equal(disabled.statusCode, 200, disabled.body);
    const saved = f.db.getIntegration(id)!;
    assert.deepEqual([saved.enabled, saved.jiraConnectionId, saved.freshConnectionId], [false, ids.jiraConnectionId, ids.freshConnectionId]);

    // Enabling it is still refused, and the stored rule stays as it was.
    const enabling = await post(ruleBody({ id, ...ids, name: 'Renamed', enabled: true }));
    assert.equal(enabling.statusCode, 409, enabling.body);
    assert.deepEqual([f.db.getIntegration(id)!.enabled, f.db.getIntegration(id)!.name], [false, 'Rule']);
    bodies.push(enabled.body, disabled.body, enabling.body);
  }
  assert.doesNotMatch(bodies.join('\n') + logged(), /SECRET|enc:v1/);
});

test('an enabled rule whose connection became unreadable can be disabled by saving its body with enabled:false', async t => {
  const f = await fixture(t);
  const ids = addConnections(f.db);
  const body = ruleBody({ ...ids, name: 'Orders' });
  assert.equal((await f.call('POST', '/api/integrations', body)).statusCode, 200);
  assert.equal(f.db.getIntegration('rule')!.enabled, true);
  storeRawConfig(f.db, ids.jiraConnectionId, DAMAGED);

  const unchanged = await f.call('POST', '/api/integrations', body);
  assert.equal(unchanged.statusCode, 409, unchanged.body);
  assert.equal(unchanged.json().error, `The rule cannot be saved enabled: ${unreadableError('jira', 'Jira', ids.jiraConnectionId, 'DAMAGED')}`);
  assert.equal(f.db.getIntegration('rule')!.enabled, true);

  const disabled = await f.call('POST', '/api/integrations', { ...body, enabled: false });
  assert.equal(disabled.statusCode, 200, disabled.body);
  const stored = f.db.getIntegration('rule')!;
  assert.deepEqual([stored.enabled, stored.name, stored.jiraConnectionId, stored.freshConnectionId], [false, 'Orders', ids.jiraConnectionId, ids.freshConnectionId]);
});

test('an unreadable connection of the wrong type is refused with the type error, not the unreadable one', async t => {
  const f = await fixture(t);
  const ids = addConnections(f.db);
  const lockedFresh = addFreshConnection(f.db, { name: 'Locked Fresh' });
  const damagedJira = addJiraConnection(f.db, { name: 'Damaged Jira' });
  storeRawConfig(f.db, lockedFresh, KEY_MISSING);
  storeRawConfig(f.db, damagedJira, DAMAGED);

  for (const enabled of [false, true]) {
    const jiraSide = await f.call('POST', '/api/integrations', ruleBody({ enabled, jiraConnectionId: lockedFresh, freshConnectionId: ids.freshConnectionId }));
    assert.equal(jiraSide.statusCode, 400, jiraSide.body);
    assert.deepEqual(jiraSide.json(), { error: 'jiraConnectionId does not refer to a Jira connection' });
    const freshSide = await f.call('POST', '/api/integrations', ruleBody({ enabled, jiraConnectionId: ids.jiraConnectionId, freshConnectionId: damagedJira }));
    assert.equal(freshSide.statusCode, 400, freshSide.body);
    assert.deepEqual(freshSide.json(), { error: 'freshConnectionId does not refer to a Freshworks connection' });
  }
  assert.equal(f.db.getIntegration('rule'), null);
});

// ---------------------------------------------------------------------------------------------
// API: metadata routes
// ---------------------------------------------------------------------------------------------

test('GET /api/fresh/metadata marks custom fields of either product', async t => {
  const f = await fixture(t);
  const ids = addConnections(f.db);
  t.mock.method(FreshClient.prototype, 'getTicketFields', async () => [
    { name: 'site', label: 'Site', default_field: false },
    { name: 'tier', label: 'Tier', default: false },
    { name: 'subject', label: 'Subject', default_field: true },
    { name: 'status', label: 'Status', default: true }
  ]);
  t.mock.method(FreshClient.prototype, 'getAgents', async () => ({ items: [], truncated: false }));
  t.mock.method(FreshClient.prototype, 'getDepartments', async () => ({ items: [], truncated: false }));
  t.mock.method(FreshClient.prototype, 'getGroups', async () => ({ items: [], truncated: false }));
  t.mock.method(FreshClient.prototype, 'getWorkspaces', async () => ({ items: [], truncated: false }));
  const res = await f.call('GET', `/api/fresh/metadata?connectionId=${ids.freshConnectionId}`);
  assert.deepEqual(res.json().fields.map((field: any) => [field.name, field.custom]),
    [['site', true], ['tier', true], ['subject', false], ['status', false]]);
});

test('metadata routes require the connectionId of a connection of the right type', async t => {
  const f = await fixture(t);
  const ids = addConnections(f.db);
  const jiraCalls: string[] = [];
  t.mock.method(JiraClient.prototype, 'getAllProjects', async function (this: any) { jiraCalls.push(this.config.baseUrl); return { items: [{ key: 'P' }], truncated: false }; });
  t.mock.method(JiraClient.prototype, 'getAllIssueTypes', async () => [{ name: 'Task' }]);
  t.mock.method(JiraClient.prototype, 'getAllStatuses', async () => [{ name: 'Open' }]);
  t.mock.method(JiraClient.prototype, 'getAllPriorities', async () => [{ name: 'High' }]);
  t.mock.method(JiraClient.prototype, 'getProjectFieldsAndStatuses', async () => ({ statuses: [], issueTypes: [] }));
  t.mock.method(JiraClient.prototype, 'getAssignableUsers', async () => []);
  const ticketFields = [
    { name: 'subject', label: 'Subject' },
    { name: 'status', label: 'Status', choices: [{ id: 3, value: 'Pending' }, { id: 2, value: 'Open' }, { id: 6, value: 'On hold' }] },
    { name: 'product', label: 'Product', choices: { Example: 12 } }
  ];
  t.mock.method(FreshClient.prototype, 'getTicketFields', async () => ticketFields);
  t.mock.method(FreshClient.prototype, 'getAgents', async () => ({ items: [], truncated: false }));
  t.mock.method(FreshClient.prototype, 'getDepartments', async () => ({ items: [], truncated: false }));
  t.mock.method(FreshClient.prototype, 'getGroups', async () => ({ items: [], truncated: false }));
  t.mock.method(FreshClient.prototype, 'getWorkspaces', async () => ({ items: [], truncated: false }));

  const jiraUrls = ['/api/jira/projects', '/api/jira/issuetypes', '/api/jira/statuses', '/api/jira/priorities', '/api/jira/project/P/details'];
  for (const url of [...jiraUrls, '/api/fresh/metadata']) {
    const missing = await f.call('GET', url);
    assert.equal(missing.statusCode, 400, url);
    assert.deepEqual(missing.json(), { error: 'connectionId query parameter is required' });
    const unknown = await f.call('GET', `${url}?connectionId=nope`);
    assert.equal(unknown.statusCode, 400, url);
    const wrongId = url.startsWith('/api/jira') ? ids.freshConnectionId : ids.jiraConnectionId;
    const wrong = await f.call('GET', `${url}?connectionId=${wrongId}`);
    assert.equal(wrong.statusCode, 400, url);
    assert.equal(wrong.json().error, url.startsWith('/api/jira') ? 'connectionId does not refer to a Jira connection' : 'connectionId does not refer to a Freshworks connection');
  }
  for (const url of jiraUrls) assert.equal((await f.call('GET', `${url}?connectionId=${ids.jiraConnectionId}`)).statusCode, 200, url);
  const freshMetadata = await f.call('GET', `/api/fresh/metadata?connectionId=${ids.freshConnectionId}`);
  assert.equal(freshMetadata.statusCode, 200);
  // The status choices are offered beside the raw fields, which gain only `custom`.
  assert.deepEqual(freshMetadata.json(), {
    fields: ticketFields.map(field => ({ ...field, custom: false })), agents: [], departments: [], groups: [], companies: [],
    products: [],
    statuses: [{ id: 2, name: 'Open' }, { id: 3, name: 'Pending' }, { id: 6, name: 'On hold' }],
    fieldOptions: { status: ['Pending (ID: 3)', 'Open (ID: 2)', 'On hold (ID: 6)'], product: ['Example (ID: 12)'] }, truncated: [],
    workspaces: []
  });
  // Products are a Freshdesk routing choice: the same field on a Freshservice connection (above) offers none.
  const desk = addFreshConnection(f.db, { config: { platform: 'freshdesk', domain: 'test.freshdesk.com' } });
  t.mock.method(FreshClient.prototype, 'getCompanies', async () => ({ items: [{ id: 5, name: 'Acme' }], truncated: false }));
  const deskMetadata = (await f.call('GET', `/api/fresh/metadata?connectionId=${desk}`)).json();
  assert.deepEqual([deskMetadata.products, deskMetadata.companies], [[{ id: 12, name: 'Example' }], [{ id: 5, name: 'Acme' }]]);
  // One page of assignable users is all the details read; a full page says the list may be cut (Project Pitfalls §33).
  assert.equal((await f.call('GET', `/api/jira/project/P/details?connectionId=${ids.jiraConnectionId}`)).json().assignableUsersTruncated, false);

  // The metadata of the requested connection is read, not of a global one.
  const second = addJiraConnection(f.db, { config: { baseUrl: 'https://second.atlassian.net' } });
  await f.call('GET', `/api/jira/projects?connectionId=${second}`);
  assert.equal(jiraCalls.at(-1), 'https://second.atlassian.net');
});

test('project details say the assignable users may be cut when the one page read is full', async t => {
  const f = await fixture(t);
  const ids = addConnections(f.db);
  t.mock.method(JiraClient.prototype, 'getProjectFieldsAndStatuses', async () => ({ statuses: [], issueTypes: [] }));
  let users = Array.from({ length: 99 }, (_, i) => ({ accountId: 'a' + i }));
  t.mock.method(JiraClient.prototype, 'getAssignableUsers', async () => users);
  const details = async () => (await f.call('GET', `/api/jira/project/P/details?connectionId=${ids.jiraConnectionId}`)).json();
  assert.equal((await details()).assignableUsersTruncated, false);
  users = Array.from({ length: 100 }, (_, i) => ({ accountId: 'a' + i }));
  const full = await details();
  assert.equal(full.assignableUsers.length, 100);
  assert.equal(full.assignableUsersTruncated, true);
});

test('metadata routes reuse one paced client per connection until its configuration changes, and report truncated lists', async t => {
  const pause = new RateLimitPause();
  const f = await fixture(t, { rateLimitPause: pause });
  const ids = addConnections(f.db);
  const jiraClients: any[] = [];
  const freshClients: any[] = [];
  t.mock.method(FreshClient.prototype, 'getCompanies', async () => ({ items: [{ id: 5 }], truncated: true }));
  t.mock.method(JiraClient.prototype, 'getAllProjects', async function (this: any) { jiraClients.push(this); return { items: [{ key: 'P' }], truncated: true }; });
  t.mock.method(JiraClient.prototype, 'getAllStatuses', async function (this: any) { jiraClients.push(this); return []; });
  t.mock.method(FreshClient.prototype, 'getTicketFields', async function (this: any) { freshClients.push(this); return []; });
  t.mock.method(FreshClient.prototype, 'getAgents', async () => ({ items: [{ id: 1 }], truncated: false }));
  t.mock.method(FreshClient.prototype, 'getDepartments', async () => ({ items: [], truncated: true }));
  t.mock.method(FreshClient.prototype, 'getGroups', async () => ({ items: [{ id: 7 }], truncated: true }));
  t.mock.method(FreshClient.prototype, 'getWorkspaces', async () => ({ items: [{ id: 3, name: 'HR', primary: false }], truncated: true }));

  const projects = await f.call('GET', `/api/jira/projects?connectionId=${ids.jiraConnectionId}`);
  assert.deepEqual(projects.json(), { projects: [{ key: 'P' }], truncated: true });
  await f.call('GET', `/api/jira/statuses?connectionId=${ids.jiraConnectionId}`);
  const fresh = await f.call('GET', `/api/fresh/metadata?connectionId=${ids.freshConnectionId}`);
  assert.deepEqual(fresh.json(), { fields: [], agents: [{ id: 1 }], departments: [], groups: [{ id: 7 }], companies: [{ id: 5 }], products: [], statuses: [], fieldOptions: {}, truncated: ['departments', 'groups', 'companies', 'workspaces'],
    workspaces: [{ id: 3, name: 'HR', primary: false }] });
  await f.call('GET', `/api/fresh/metadata?connectionId=${ids.freshConnectionId}`);

  assert.equal(jiraClients.length, 2);
  assert.equal(jiraClients[0], jiraClients[1], 'one Jira client for both routes');
  assert.equal(jiraClients[0].connectionId, ids.jiraConnectionId, 'the client is paced and tags its errors with the connection');
  assert.equal(freshClients[0], freshClients[1], 'one Freshworks client across requests');

  // A new secret replaces the client, and with it the cached lists.
  const jira = f.db.getConnection(ids.jiraConnectionId)!;
  addJiraConnection(f.db, { id: ids.jiraConnectionId, config: { ...(jira.config as any), apiToken: 'rotated' } });
  await f.call('GET', `/api/jira/projects?connectionId=${ids.jiraConnectionId}`);
  assert.notEqual(jiraClients[2], jiraClients[0]);
});

test('a rate limit on a metadata route pauses the connection site like a sync request', async t => {
  const pause = new RateLimitPause();
  const f = await fixture(t, { rateLimitPause: pause });
  const ids = addConnections(f.db);
  t.mock.method(FreshClient.prototype, 'getTicketFields', async function (this: any) {
    throw Object.assign(new Error('Too Many Requests'), { response: { status: 429, headers: { 'retry-after': '30' } }, connectionId: this.connectionId });
  });
  t.mock.method(FreshClient.prototype, 'getAgents', async () => ({ items: [], truncated: false }));
  t.mock.method(FreshClient.prototype, 'getDepartments', async () => ({ items: [], truncated: false }));
  t.mock.method(FreshClient.prototype, 'getGroups', async () => ({ items: [], truncated: false }));
  t.mock.method(FreshClient.prototype, 'getWorkspaces', async () => ({ items: [], truncated: false }));
  t.mock.method(JiraClient.prototype, 'getAllStatuses', async () => { throw Object.assign(new Error('boom'), { response: { status: 500 } }); });

  const limited = await f.call('GET', `/api/fresh/metadata?connectionId=${ids.freshConnectionId}`);
  assert.equal(limited.statusCode, 500);
  const remaining = pause.remainingMs(ids.freshConnectionId);
  assert.ok(remaining > 25_000 && remaining <= 30_000, `paused for Retry-After, got ${remaining}`);

  const failed = await f.call('GET', `/api/jira/statuses?connectionId=${ids.jiraConnectionId}`);
  assert.equal(failed.statusCode, 500);
  assert.equal(pause.remainingMs(ids.jiraConnectionId), 0, 'other failures pause nothing');
  assert.equal('retryAfterSec' in failed.json(), false);
});

test('a metadata route says in retryAfterSec when a rate limited site can be asked again (JFSHD-182)', async t => {
  const pause = new RateLimitPause();
  const f = await fixture(t, { rateLimitPause: pause });
  let status = 429;
  const refuse = async function (this: any): Promise<never> {
    throw Object.assign(new Error('Refused'), { response: { status, headers: status === 429 ? { 'retry-after': '30' } : {} }, connectionId: this.connectionId });
  };
  const empty = async () => ({ items: [], truncated: false });
  t.mock.method(JiraClient.prototype, 'getProjectFieldsAndStatuses', async () => ({ statuses: [], issueTypes: [{ id: '1', name: 'Task' }] }));
  t.mock.method(JiraClient.prototype, 'getAssignableUsers', refuse);
  t.mock.method(JiraClient.prototype, 'getCreateMetaFields', refuse);
  t.mock.method(FreshClient.prototype, 'getTicketFields', refuse);
  for (const method of ['getAgents', 'getDepartments', 'getGroups', 'getWorkspaces'] as const) t.mock.method(FreshClient.prototype, method, empty);
  const urls = (ids: { jiraConnectionId: string; freshConnectionId: string }) => [
    [`/api/jira/createmeta?connectionId=${ids.jiraConnectionId}&projectKey=P&issueType=Task`, ids.jiraConnectionId],
    [`/api/jira/project/P/details?connectionId=${ids.jiraConnectionId}`, ids.jiraConnectionId],
    [`/api/fresh/metadata?connectionId=${ids.freshConnectionId}`, ids.freshConnectionId],
  ];
  /** A pair of connections to sites of their own, so that one pause says nothing about the next request. */
  const pair = (n: number) => ({ jiraConnectionId: addJiraConnection(f.db, { config: { baseUrl: `https://site${n}.atlassian.net` } }),
    freshConnectionId: addFreshConnection(f.db, { config: { domain: `site${n}.freshservice.com` } }) });

  for (let n = 0; n < 3; n++) {
    const [url, connectionId] = urls(pair(n))[n];
    const res = await f.call('GET', url);
    assert.equal(res.statusCode, 500, url);
    assert.ok(res.json().error, url);
    assert.ok(res.json().retryAfterSec > 25 && res.json().retryAfterSec <= 30, `${url}: ${res.json().retryAfterSec}`);
    assert.ok(pause.remainingMs(connectionId) > 25_000, url);
  }

  status = 403;
  for (const [url, connectionId] of urls(pair(3))) {
    const res = await f.call('GET', url);
    assert.equal(res.statusCode, 500, url);
    assert.deepEqual(Object.keys(res.json()), ['error'], url);
    // Nor does it when the site is limited for another reason: the refusal does not end with the pause.
    pause.pause(connectionId, 60);
    assert.deepEqual(Object.keys((await f.call('GET', url)).json()), ['error'], url);
  }
});

test('a Freshworks catalogue read stopped by an already limited site says when to ask again (JFSHD-182)', async t => {
  const pause = new RateLimitPause();
  const f = await fixture(t, { rateLimitPause: pause });
  const ids = addConnections(f.db);
  t.mock.method(FreshClient.prototype, 'getTicketFields', async () => []);
  const catalogues = (['getAgents', 'getDepartments', 'getGroups', 'getWorkspaces'] as const)
    .map(method => t.mock.method(FreshClient.prototype, method, async () => ({ items: [], truncated: false })));
  const url = `/api/fresh/metadata?connectionId=${ids.freshConnectionId}`;
  // A first read puts the connection into the bucket of its site, as any request before the limit does.
  assert.equal((await f.call('GET', url)).statusCode, 200);
  pause.pause(ids.freshConnectionId, 45);
  // The catalogues are now read by the real client, which sends no page to a limited site.
  for (const catalogue of catalogues) catalogue.mock.restore();
  const res = await f.call('GET', url);
  assert.equal(res.statusCode, 500);
  assert.match(res.json().error, /rate limited; the list was not read completely/);
  assert.ok(res.json().retryAfterSec > 40 && res.json().retryAfterSec <= 45, String(res.json().retryAfterSec));
});

// ---------------------------------------------------------------------------------------------
// Storage: encryption at rest
// ---------------------------------------------------------------------------------------------

test('updateConnection returns false for a missing id without inserting a row', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const id = addJiraConnection(db);
  const existing = db.getConnection(id)!;

  assert.equal(db.updateConnection({ ...existing, id: 'missing' }), false);
  assert.equal(db.getConnection('missing'), null);
  assert.deepEqual(db.getConnections(), [existing]);
});

test('updateConnection stores the changed config encrypted when a key is configured', t => {
  const db = new AppDatabase(':memory:', { encryptionKey: 'connection-test-key' });
  t.after(() => db.close());
  const id = addJiraConnection(db);
  const existing = db.getConnection(id)!;
  assert.equal(existing.type, 'jira');
  const config = { ...existing.config, apiToken: 'rotated-secret-token' };
  const name = 'Renamed Jira';

  assert.equal(db.updateConnection({ ...existing, name, config }), true);
  assert.equal(db.getConnection(id)?.name, name);
  assert.deepEqual(db.getJiraConnectionConfig(id), config);
  const raw: Database.Database = (db as any).db;
  const stored = raw.prepare('SELECT config FROM connections WHERE id = ?').get(id) as { config: string };
  assert.match(stored.config, /^enc:v1:/);
  assert.ok(!stored.config.includes(config.apiToken));
});

test('connection secrets are encrypted at rest with a key, plaintext rows are encrypted at startup and a wrong key fails startup', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'connections-encryption-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sync.db');
  const rawConfigs = () => {
    const raw = new Database(file, { readonly: true });
    try { return (raw.prepare('SELECT config FROM connections ORDER BY id').all() as Array<{ config: string }>).map(row => row.config); } finally { raw.close(); }
  };

  const plain = new AppDatabase(file);
  const jiraId = addJiraConnection(plain, { id: 'a' });
  plain.close();
  assert.ok(rawConfigs()[0].includes(TEST_JIRA_CONFIG.apiToken), 'without a key the row is plaintext');

  const keyed = new AppDatabase(file, { encryptionKey: 'connection-test-key' });
  assert.ok(rawConfigs().every(config => config.startsWith('enc:v1:')), 'startup encrypts plaintext rows');
  addFreshConnection(keyed, { id: 'b' });
  assert.ok(rawConfigs().every(config => config.startsWith('enc:v1:') && !config.includes('secret')), 'new rows are written encrypted');
  assert.deepEqual(keyed.getJiraConnectionConfig(jiraId), TEST_JIRA_CONFIG);
  assert.deepEqual(keyed.getFreshConnectionConfig('b'), TEST_FRESH_CONFIG);
  keyed.close();
  const bytes = fs.readFileSync(file);
  for (const secret of [TEST_JIRA_CONFIG.apiToken, TEST_FRESH_CONFIG.apiKey]) assert.ok(!bytes.includes(secret), `${secret} left in the database file`);

  assert.throws(() => new AppDatabase(file, { encryptionKey: 'another-key' }), /could not be decrypted; check SETTINGS_ENCRYPTION_KEY/);
  const noKey = new AppDatabase(file);
  try { assert.throws(() => noKey.getJiraConnectionConfig(jiraId), /SETTINGS_ENCRYPTION_KEY is required/); } finally { noKey.close(); }
});

test('connection reads throw a fixed message that never quotes the stored text', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const id = addJiraConnection(db, { name: 'Broken Jira' });
  (db as any).db.prepare("UPDATE connections SET config = 'SECRET-TOKEN-123' WHERE id = ?").run(id);
  for (const read of [() => db.getConnection(id), () => db.getJiraConnectionConfig(id), () => db.getConnections('jira')]) {
    assert.throws(read, (error: unknown) => {
      assert.ok(error instanceof ConnectionUnreadableError);
      assert.equal(error.message, `Jira connection "Broken Jira" (${id}) cannot be read: its stored configuration is not valid; replace its configuration on the Connections tab, or restore the database from a backup`);
      assert.equal(error.cause, undefined, 'the parser error is discarded');
      assert.doesNotMatch(`${error.message} ${error.stack}`, /SECRET/);
      return true;
    });
  }
  assert.deepEqual(db.getConnectionSummaries().map(row => ({ ...row })), [{ id, name: 'Broken Jira', type: 'jira' }]);
  assert.equal(connectionReader(db)(id), null);
});

test('a configuration that parses but lacks a required field is as unreadable as one that does not (JFSHD-208)', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const jira = addJiraConnection(db, { name: 'Jira' });
  const fresh = addFreshConnection(db, { name: 'Fresh' });
  const { baseUrl, email, apiToken } = TEST_JIRA_CONFIG;
  const { platform, domain, apiKey } = TEST_FRESH_CONFIG;
  const cases: Array<[string, unknown]> = [
    ...[null, 'SECRET-TEXT', 7, [], {}].flatMap((config): Array<[string, unknown]> => [[jira, config], [fresh, config]]),
    [jira, { email, apiToken }], [jira, { baseUrl, apiToken }], [jira, { baseUrl, email }],
    [jira, { baseUrl: { x: 'SECRET-FIELD' }, email, apiToken }], [jira, { baseUrl: '', email, apiToken }], [jira, { baseUrl: '  ', email, apiToken }],
    [fresh, { platform, apiKey }], [fresh, { platform, domain }], [fresh, { platform, domain: 5, apiKey }], [fresh, { platform, domain: '', apiKey }]
  ];
  for (const [id, config] of cases) {
    storeRawConfig(db, id, JSON.stringify(config));
    const [type, name] = id === jira ? ['jira', 'Jira'] as const : ['fresh', 'Fresh'] as const;
    assert.throws(() => db.getConnection(id), (error: unknown) => {
      assert.ok(error instanceof ConnectionUnreadableError, JSON.stringify(config));
      assert.equal(error.message, unreadableError(type, name, id, 'DAMAGED'));
      return true;
    }, JSON.stringify(config));
  }
  // The optional fields may be absent, and so may the platform, which readers only compare.
  storeRawConfig(db, jira, JSON.stringify({ baseUrl, email, apiToken }));
  storeRawConfig(db, fresh, JSON.stringify({ domain, apiKey }));
  assert.deepEqual(db.getJiraConnectionConfig(jira), { baseUrl, email, apiToken });
  assert.deepEqual(db.getFreshConnectionConfig(fresh), { domain, apiKey });
});

test('a connection stored without its site is listed as unreadable and can be replaced (JFSHD-208)', async t => {
  const f = await fixture(t);
  const logged = captureConsole(t);
  const providers = stubProviders(t);
  const jira = addJiraConnection(f.db, { name: 'Jira' });
  const fresh = addFreshConnection(f.db, { name: 'Fresh' });
  storeRawConfig(f.db, jira, '{"email":"a","apiToken":"SECRET-OLD"}');
  storeRawConfig(f.db, fresh, '{}');

  const list = await f.call('GET', '/api/connections');
  assert.equal(list.statusCode, 200, list.body);
  assert.deepEqual(list.json().connections.map((c: any) => [c.id, c.unreadable, c.error, c.config]), [
    [jira, true, unreadableError('jira', 'Jira', jira, 'DAMAGED'), undefined],
    [fresh, true, unreadableError('fresh', 'Fresh', fresh, 'DAMAGED'), undefined]
  ]);
  for (const id of [jira, fresh]) assert.equal((await f.call('POST', `/api/connections/${id}/test`)).statusCode, 409);

  // Nothing stored is reused: without the secret the replacement is refused before any provider call.
  const blank = await f.call('PUT', `/api/connections/${jira}`, { config: { baseUrl: TEST_JIRA_CONFIG.baseUrl, email: TEST_JIRA_CONFIG.email, apiToken: '' } });
  assert.equal(blank.statusCode, 400, blank.body);
  assert.deepEqual([...providers.jiraTokens(), ...providers.freshKeys()], []);
  for (const [id, config] of [[jira, { ...TEST_JIRA_CONFIG, apiToken: 'NEW-TOKEN' }], [fresh, { ...TEST_FRESH_CONFIG, apiKey: 'NEW-KEY' }]] as const) {
    const replaced = await f.call('PUT', `/api/connections/${id}`, { config });
    assert.equal(replaced.statusCode, 200, replaced.body);
    assert.deepEqual(f.db.getConnection(id)!.config, config);
  }
  assert.doesNotMatch(list.body + blank.body + logged(), /SECRET/);
});

test('listConnections returns an unreadable connection with its row columns and error instead of throwing', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const readable = addJiraConnection(db, { name: 'Readable' });
  const damaged = addJiraConnection(db, { name: 'Damaged' });
  const locked = addFreshConnection(db, { name: 'Locked' });
  storeRawConfig(db, damaged, '{"x":SECRET-FIELD');
  storeRawConfig(db, locked, KEY_MISSING);
  assert.throws(() => db.getConnections(), ConnectionUnreadableError, 'getConnections still fails as a whole');

  const listed = db.listConnections();
  assert.deepEqual(listed.map(entry => entry.id), [readable, damaged, locked]);
  assert.deepEqual(listed[0], db.getConnection(readable));
  const [, broken, missing] = listed as any[];
  assert.deepEqual(Object.keys(broken).sort(), ['createdAt', 'id', 'name', 'type', 'unreadable', 'updatedAt']);
  assert.deepEqual([broken.name, broken.type, typeof broken.createdAt, typeof broken.updatedAt], ['Damaged', 'jira', 'string', 'string']);
  for (const [entry, reason] of [[broken, 'DAMAGED'], [missing, 'KEY_MISSING']] as const) {
    assert.ok(entry.unreadable instanceof ConnectionUnreadableError);
    assert.deepEqual([entry.unreadable.connectionId, entry.unreadable.connectionType, entry.unreadable.reason], [entry.id, entry.type, reason]);
    assert.equal(entry.unreadable.message, unreadableError(entry.type, entry.name, entry.id, reason));
    assert.doesNotMatch(`${entry.unreadable.message} ${entry.unreadable.stack}`, /SECRET/);
  }
  assert.deepEqual(db.listConnections('fresh').map(entry => [entry.id, 'unreadable' in entry]), [[locked, true]]);
  assert.deepEqual(db.listConnections('jira').map(entry => [entry.id, 'unreadable' in entry]), [[readable, false], [damaged, true]]);

  // Only an unreadable configuration is caught; any other failure still propagates.
  t.mock.method(db as any, 'connectionFromRow', () => { throw new Error('unexpected failure'); });
  assert.throws(() => db.listConnections(), /^Error: unexpected failure$/);
});

// ---------------------------------------------------------------------------------------------
// Identity: records are identified within their connection
// ---------------------------------------------------------------------------------------------

function sharedBarrier(parties: number) {
  let arrived = 0;
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return async () => { if (++arrived === parties) open(); await opened; };
}

const baseRule = (id: string, ids: { jiraConnectionId: string; freshConnectionId: string }): IntegrationRule => ({
  id, name: id, enabled: true, jiraProjectKey: 'ABC', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
  fieldMappings: [{ jiraField: 'summary', freshField: 'subject', direction: 'BIDIRECTIONAL' }], statusMappings: [], priorityMappings: [],
  userSync: { autoMapByEmail: false, userMappings: [] }, issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
  syncComments: false, syncInternalNotes: false, syncAttachments: false, syncInlineImages: false, pairingCommentEnabled: false,
  createdAt: '', updatedAt: '', ...ids
} as IntegrationRule);

test('the same Jira key on two Jira sites and the same ticket number in Freshservice and Freshdesk are different records', async t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const jiraA = addJiraConnection(db, { name: 'Jira A', config: { baseUrl: 'https://a.atlassian.net' } });
  const jiraB = addJiraConnection(db, { name: 'Jira B', config: { baseUrl: 'https://b.atlassian.net' } });
  const service = addFreshConnection(db, { name: 'Freshservice', config: { platform: 'freshservice', domain: 'a.freshservice.com' } });
  const desk = addFreshConnection(db, { name: 'Freshdesk', config: { platform: 'freshdesk', domain: 'a.freshdesk.com' } });
  db.saveIntegration(baseRule('one', { jiraConnectionId: jiraA, freshConnectionId: service }));
  db.saveIntegration(baseRule('two', { jiraConnectionId: jiraB, freshConnectionId: desk }));

  // Each provider is a fake whose ids deliberately repeat: ABC-1 on both Jira sites, ticket #5 in both Freshworks accounts.
  const barrier = sharedBarrier(2);
  const providers = (label: string) => {
    const state = { ticket: undefined as any, issue: undefined as any, creates: 0 };
    const fresh: any = {
      createTicket: async (params: any) => { state.creates++; await barrier(); state.ticket = { id: 5, subject: params.subject, description: params.description, status: 2, priority: 2, responder_id: null }; return structuredClone(state.ticket); },
      getTicket: async () => structuredClone(state.ticket), updateTicket: async () => state.ticket, getTicketUrl: (id: number) => `https://${label}/${id}`
    };
    const jira: any = {
      getIssue: async () => structuredClone(state.issue), updateIssue: async () => {}, transitionIssueToStatus: async () => true,
      validateFieldsAgainstEditMeta: async (_: string, fields: any) => ({ validFields: fields, droppedFields: [] }), addComment: async () => ({ id: 'c' })
    };
    return { state, fresh, jira };
  };
  const fakes: Record<string, ReturnType<typeof providers>> = { one: providers('service'), two: providers('desk') };
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  const resolveClients = engine.getClients.bind(engine);
  // Real connection resolution (ids), fake HTTP.
  engine.getClients = (integrationId: string) => ({ ...resolveClients(integrationId), jiraClient: fakes[integrationId].jira, freshClient: fakes[integrationId].fresh });
  const issueFor = (id: string) => {
    fakes[id].state.issue = { id: '10', key: 'ABC-1', fields: { project: { key: 'ABC' }, issuetype: { name: 'Task' }, summary: `from ${id}`, description: null, status: { name: 'To Do' }, priority: { name: 'Medium' }, assignee: null, updated: '2026-01-01T00:00:00Z' } };
    return { issue: structuredClone(fakes[id].state.issue), integrationId: id, triggerSource: 'POLLING' };
  };

  // Both creates are in flight at once (the barrier needs both): the locks of ABC-1 on the two sites do not collide.
  const results = await Promise.all([engine.handleJiraEvent(issueFor('one')), engine.handleJiraEvent(issueFor('two'))]);
  assert.deepEqual(results, [true, true]);
  assert.deepEqual([fakes.one.state.creates, fakes.two.state.creates], [1, 1]);
  assert.equal(engine.activeLocks.size, 0);

  const first = db.getSyncLinkByJiraKey(jiraA, 'ABC-1')!;
  const second = db.getSyncLinkByJiraKey(jiraB, 'ABC-1')!;
  assert.notEqual(first.id, second.id);
  assert.deepEqual([first.integrationId, second.integrationId], ['one', 'two']);
  assert.equal(db.getSyncLinkByFreshId(service, 5)!.id, first.id);
  assert.equal(db.getSyncLinkByFreshId(desk, 5)!.id, second.id);
  assert.equal(db.getSyncLinkByJiraKey('', 'ABC-1'), null);
  assert.equal(db.getSyncLinkByFreshId(jiraA, 5), null, 'a connection id of another kind matches nothing');

  // The creation intents (one per source record) coexist and stay separate.
  const intents = db.listCreationIntents();
  assert.equal(intents.length, 2);
  assert.deepEqual(intents.map(intent => intent.sourceId), ['ABC-1', 'ABC-1']);
  assert.deepEqual(intents.map(intent => intent.sourceConnectionId).sort(), [jiraA, jiraB].sort());
  assert.notEqual(intents[0].marker, intents[1].marker);

  // Ticket #5 in each account maps to its own issue: a Freshworks event updates only that account's link.
  fakes.two.state.ticket = { ...fakes.two.state.ticket, subject: 'edited in Freshdesk', updated_at: '2026-02-01T00:00:00Z' };
  const jiraUpdates: Array<[string, any]> = [];
  fakes.two.jira.updateIssue = async (key: string, fields: any) => { jiraUpdates.push([key, fields]); };
  fakes.two.state.issue.fields.updated = '2026-01-01T00:00:00Z';
  await engine.handleFreshEvent({ ticket: structuredClone(fakes.two.state.ticket), integrationId: 'two', triggerSource: 'POLLING' });
  assert.equal(jiraUpdates.length, 1);
  assert.equal(db.getSyncLinkByFreshId(service, 5)!.id, first.id, 'the other account link is untouched');
  assert.equal(db.getSyncLinkByFreshId(desk, 5)!.integrationId, 'two');
});

/**
 * Two Jira connections to one site (the 2026-11-29 incident): rule 'old' (disabled by default) on X and rule 'new' on Y
 * share Freshworks connection F unless `newFresh` gives 'new' a Freshworks connection of its own.
 */
function sameSiteFixture(t: TestContext, options: { newFresh?: Partial<FreshConfig>; rule?: Partial<IntegrationRule>; oldEnabled?: boolean; newRule?: Partial<IntegrationRule> } = {}) {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const X = addJiraConnection(db, { name: 'Old Jira', config: { baseUrl: 'https://same.atlassian.net' } });
  const Y = addJiraConnection(db, { name: 'Service account', config: { baseUrl: 'https://SAME.atlassian.net/' } });
  const F = addFreshConnection(db, { name: 'Freshworks' });
  const newFresh = options.newFresh ? addFreshConnection(db, { name: 'Other Freshworks', config: options.newFresh }) : F;
  db.saveIntegration({ ...baseRule('old', { jiraConnectionId: X, freshConnectionId: F }), ...options.rule, enabled: options.oldEnabled ?? false });
  db.saveIntegration({ ...baseRule('new', { jiraConnectionId: Y, freshConnectionId: newFresh }), ...options.rule, ...options.newRule });

  const issue = (key: string, id = '10') => ({ id, key, fields: { project: { key: 'ABC' }, issuetype: { name: 'Task' }, summary: `Issue ${key}`, description: null,
    status: { name: 'To Do' }, priority: { name: 'Medium' }, assignee: null, updated: '2026-01-01T00:00:00Z' } });
  let nextTicketId = 100;
  const state = { creates: 0, issueCreates: 0, tickets: new Map<number, any>(), matchesIssueJql: async (): Promise<boolean> => true };
  const fresh: any = {
    createTicket: async (params: any) => {
      state.creates++;
      const ticket = { id: nextTicketId++, subject: params.subject, description: params.description, status: 2, priority: 2, responder_id: null };
      state.tickets.set(ticket.id, ticket);
      return structuredClone(ticket);
    },
    getTicket: async (id: number) => structuredClone(state.tickets.get(Number(id))),
    updateTicket: async (id: number) => structuredClone(state.tickets.get(Number(id))),
    getTicketUrl: (id: number) => `https://fresh/${id}`
  };
  const jira: any = {
    getIssue: async (key: string) => issue(key), matchesIssueJql: () => state.matchesIssueJql(),
    createIssue: async () => { state.issueCreates++; return { id: '500', key: 'ABC-500' }; },
    updateIssue: async () => {}, transitionIssueToStatus: async () => true,
    validateFieldsAgainstEditMeta: async (_: string, fields: any) => ({ validFields: fields, droppedFields: [] }), addComment: async () => ({ id: 'c' })
  };
  const alerts: unknown[] = [];
  const engine: any = new SyncEngine(db, { sendFailureAlert: async (...args: unknown[]) => { alerts.push(args); } } as any);
  const resolveClients = engine.getClients.bind(engine);
  engine.getClients = (integrationId: string) => ({ ...resolveClients(integrationId), jiraClient: jira, freshClient: fresh });
  const logs = (integrationId: string) => (db as any).db.prepare('SELECT status, message FROM sync_logs WHERE integration_id = ? ORDER BY rowid')
    .all(integrationId) as Array<{ status: string; message: string }>;
  const jiraEvent = (integrationId: string, key: string, over: Record<string, unknown> = {}) =>
    ({ issue: issue(key, (over.issueId as string | undefined) ?? '10'), integrationId, triggerSource: 'POLLING', ...over });
  return { db, X, Y, F, newFresh, engine, state, alerts, logs, jiraEvent };
}

test('a Jira issue linked through another connection to the same site is not created again (2026-11-29)', async t => {
  const s = sameSiteFixture(t);
  s.db.saveSyncLink({ id: 'old-link', integrationId: 'old', jiraIssueId: '10', jiraIssueKey: 'ABC-1', freshTicketId: 5, lastSyncedAt: '' });

  assert.equal(await s.engine.handleJiraEvent(s.jiraEvent('new', 'ABC-1')), false);
  assert.equal(s.state.creates, 0);
  assert.equal(s.db.getSyncLinkByJiraKey(s.Y, 'ABC-1'), null);
  assert.equal(s.db.getCreationIntent('JIRA_TO_FRESH', 'ABC-1', s.Y), null);
  assert.deepEqual(s.alerts, []);
  const logs = s.logs('new');
  assert.equal(logs.length, 1);
  assert.equal(logs[0].status, 'SKIPPED');
  assert.match(logs[0].message, /Not creating a duplicate.*ABC-1.*#5.*'old'/);

  // A moved issue (new key, same id) is the same record.
  assert.equal(await s.engine.handleJiraEvent(s.jiraEvent('new', 'ABC-9')), false);
  assert.equal(s.state.creates, 0);

  // Migration and manual sync get the reason through their diagnostics.
  const diagnostics: unknown[] = [];
  assert.equal(await s.engine.handleJiraEvent(s.jiraEvent('new', 'ABC-1', { triggerSource: 'MIGRATION', onDiagnostic: (d: unknown) => diagnostics.push(d) })), false);
  assert.equal((diagnostics[0] as any).status, 'SKIPPED');
  assert.match((diagnostics[0] as any).reason, /Not creating a duplicate/);
  assert.equal(s.logs('new').filter(log => log.status === 'FAILED').length, 0);
  assert.equal(s.state.creates, 0);
});

test('a Freshworks ticket linked through another connection to the same account is not created again', async t => {
  const s = sameSiteFixture(t, { newFresh: {} });
  s.db.saveSyncLink({ id: 'old-link', integrationId: 'old', jiraIssueId: '10', jiraIssueKey: 'ABC-1', freshTicketId: 5, lastSyncedAt: '' });
  const ticket = { id: 5, subject: 'Printer', description: '<p>x</p>', status: 2, priority: 2, responder_id: null, updated_at: '2026-01-01T00:00:00Z' };

  assert.equal(await s.engine.handleFreshEvent({ ticket, integrationId: 'new', triggerSource: 'POLLING' }), false);
  assert.equal(s.state.issueCreates, 0);
  assert.equal(s.db.getCreationIntent('FRESH_TO_JIRA', '5', s.newFresh), null);
  assert.match(s.logs('new').map(log => log.message).join('\n'), /Not creating a duplicate: Freshworks ticket #5 is already linked to Jira issue ABC-1.*same Freshworks account/);
});

test('an open or resolved creation through a same-site connection blocks creation; a rejected one does not', async t => {
  const s = sameSiteFixture(t);
  s.db.beginCreationIntent('JIRA_TO_FRESH', 'ABC-2', 'old', s.X);
  assert.equal(await s.engine.handleJiraEvent(s.jiraEvent('new', 'ABC-2')), false);
  assert.match(s.logs('new').at(-1)!.message, /unknown outcome/);
  assert.equal(s.state.creates, 0);

  s.db.setCreationIntentRejected('JIRA_TO_FRESH', 'ABC-2', true, s.X);
  assert.equal(await s.engine.handleJiraEvent(s.jiraEvent('new', 'ABC-2')), true);
  assert.equal(s.state.creates, 1);

  // The FS-12 case: the old rule's creation succeeded but was never linked.
  s.db.beginCreationIntent('JIRA_TO_FRESH', 'ABC-3', 'old', s.X);
  s.db.setCreationIntentResult('JIRA_TO_FRESH', 'ABC-3', { id: 9 }, s.X);
  assert.equal(await s.engine.handleJiraEvent(s.jiraEvent('new', 'ABC-3', { issueId: '11' })), false);
  assert.match(s.logs('new').at(-1)!.message, /counterpart \(Freshworks ticket #9\).*never linked/);
  assert.equal(s.state.creates, 1);
});

test('an issue a sibling Jira connection\'s rule created and never linked is not mirrored back as a new ticket', async t => {
  // The incident config: rule 'old' (X, F) created ABC-9 from ticket #5; the intent is resolved but no link was saved.
  const s = sameSiteFixture(t);
  const intent = s.db.beginCreationIntent('FRESH_TO_JIRA', '5', 'old', s.F);
  s.db.setCreationIntentResult('FRESH_TO_JIRA', '5', { id: '19', key: 'ABC-9' }, s.F);
  const marked = s.jiraEvent('new', 'ABC-9', { issueId: '19' });
  marked.issue.fields.description = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: `x ${intent.marker}` }] }] } as any;

  // Marker removed from the description (only the same-site check stops a duplicate), a moved key, the marker kept.
  for (const event of [s.jiraEvent('new', 'ABC-9', { issueId: '19' }), s.jiraEvent('new', 'ABC-10', { issueId: '19' }), marked]) {
    assert.equal(await s.engine.handleJiraEvent(event), false);
  }
  assert.equal(s.state.creates, 0);
  assert.equal(s.db.getCreationIntent('JIRA_TO_FRESH', 'ABC-9', s.Y), null);
  assert.deepEqual(s.alerts, []);
  const logs = s.logs('new');
  assert.deepEqual(logs.map(log => log.status), ['SKIPPED', 'SKIPPED', 'SKIPPED']);
  assert.match(logs[0].message, new RegExp(`Not creating a duplicate: Jira issue ABC-9 was created from Freshworks ticket #5 by integration 'old'.*'Old Jira'.*never linked \\(intent ${intent.marker}\\); link that pair manually`));
});

test('a ticket a sibling Freshworks connection\'s rule created and never linked is not mirrored back as a new issue', async t => {
  // Rule 'old' (X, F) created ticket #9 from ABC-3; rule 'new' (Y, F2) reads ticket #9 through a connection to the same account.
  const s = sameSiteFixture(t, { newFresh: {} });
  const intent = s.db.beginCreationIntent('JIRA_TO_FRESH', 'ABC-3', 'old', s.X);
  s.db.setCreationIntentResult('JIRA_TO_FRESH', 'ABC-3', { id: 9 }, s.X);
  const ticket = (description: string) => ({ id: 9, subject: 'Issue ABC-3', description, status: 2, priority: 2, responder_id: null, updated_at: '2026-01-01T00:00:00Z' });

  // Marker removed from the description, then the marker kept.
  for (const description of ['<p>x</p>', `<p>x</p><p>${intent.marker}</p>`]) {
    assert.equal(await s.engine.handleFreshEvent({ ticket: ticket(description), integrationId: 'new', triggerSource: 'POLLING' }), false);
  }
  assert.equal(s.state.issueCreates, 0);
  assert.equal(s.db.getCreationIntent('FRESH_TO_JIRA', '9', s.newFresh), null);
  assert.deepEqual(s.alerts, []);
  const logs = s.logs('new');
  assert.deepEqual(logs.map(log => log.status), ['SKIPPED', 'SKIPPED']);
  assert.match(logs[0].message, /Not creating a duplicate: Freshworks ticket #9 was created from Jira issue ABC-3 by integration 'old'.*'Freshworks'.*same Freshworks account.*never linked/);
});

test('concurrent creations through two same-site connections create one ticket', async t => {
  const s = sameSiteFixture(t, { oldEnabled: true, rule: { filterJiraJql: 'x' } });
  // The first run holds the issue's id lock on the site (JFSHD-124) until it has linked the issue, so the second run, on
  // another connection to the same site, waits (RecordBusyError: a queue job is postponed without an attempt) and its rerun
  // is stopped by the same-site check.
  let release!: () => void;
  const open = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const inside = new Promise<void>(resolve => { entered = resolve; });
  s.state.matchesIssueJql = async () => { entered(); await open; return true; };

  const first = s.engine.handleJiraEvent(s.jiraEvent('old', 'ABC-5'));
  await inside;
  await assert.rejects(s.engine.handleJiraEvent(s.jiraEvent('new', 'ABC-5')),
    (error: unknown) => error instanceof RecordBusyError && error.lockKey.startsWith('jiraid:'));
  s.state.matchesIssueJql = async () => true;
  release();
  assert.equal(await first, true);
  assert.equal(await s.engine.handleJiraEvent(s.jiraEvent('new', 'ABC-5')), false);
  assert.equal(s.state.creates, 1);
  const skipped = [...s.logs('old'), ...s.logs('new')].filter(log => /Not creating a duplicate/.test(log.message));
  assert.equal(skipped.length, 1);
  assert.equal(s.engine.activeLocks.size, 0);
});

test('concurrent creations through two same-account Freshworks connections create one issue', async t => {
  const s = sameSiteFixture(t, { newFresh: {}, oldEnabled: true });
  const ticket = { id: 6, subject: 'Printer', description: '<p>x</p>', status: 2, priority: 2, responder_id: null, updated_at: '2026-01-01T00:00:00Z' };
  // Each handler passes the early check and then awaits the Jira values before the creation, so the other one passes
  // its early check too: only the check right before the creation can stop one.
  const results = await Promise.all([s.engine.handleFreshEvent({ ticket: structuredClone(ticket), integrationId: 'old', triggerSource: 'POLLING' }),
    s.engine.handleFreshEvent({ ticket: structuredClone(ticket), integrationId: 'new', triggerSource: 'POLLING' })]);
  assert.deepEqual([...results].sort(), [false, true]);
  assert.equal(s.state.issueCreates, 1);
  const skipped = [...s.logs('old'), ...s.logs('new')].filter(log => /Not creating a duplicate/.test(log.message));
  assert.equal(skipped.length, 1);
  assert.equal(s.engine.activeLocks.size, 0);
});

test('the rule\'s own pending creation is recovered even when a same-site connection links the issue', async t => {
  const s = sameSiteFixture(t);
  s.db.saveSyncLink({ id: 'old-link', integrationId: 'old', jiraIssueId: '10', jiraIssueKey: 'ABC-4', freshTicketId: 5, lastSyncedAt: '' });
  s.db.beginCreationIntent('JIRA_TO_FRESH', 'ABC-4', 'new', s.Y);
  s.db.setCreationIntentResult('JIRA_TO_FRESH', 'ABC-4', { id: 7 }, s.Y);
  s.state.tickets.set(7, { id: 7, subject: 'Issue ABC-4', description: '<p>x</p>', status: 2, priority: 2, responder_id: null });

  assert.equal(await s.engine.handleJiraEvent(s.jiraEvent('new', 'ABC-4')), true);
  assert.equal(s.state.creates, 0);
  assert.equal(s.db.getSyncLinkByJiraKey(s.Y, 'ABC-4')?.freshTicketId, 7);
  assert.ok(!s.logs('new').some(log => /Not creating a duplicate/.test(log.message)));
});

test('another rule\'s creation intent on the same connection does not exempt a rule from the same-site skip', async t => {
  const s = sameSiteFixture(t);
  s.db.saveIntegration({ ...baseRule('third', { jiraConnectionId: s.Y, freshConnectionId: s.F }), enabled: false });
  s.db.saveSyncLink({ id: 'old-link', integrationId: 'old', jiraIssueId: '10', jiraIssueKey: 'ABC-8', freshTicketId: 5, lastSyncedAt: '' });
  s.db.beginCreationIntent('JIRA_TO_FRESH', 'ABC-8', 'third', s.Y);

  assert.equal(await s.engine.handleJiraEvent(s.jiraEvent('new', 'ABC-8')), false);
  assert.equal(s.state.creates, 0);
  assert.deepEqual(s.alerts, []);
  const logs = s.logs('new');
  assert.equal(logs.length, 1);
  assert.equal(logs[0].status, 'SKIPPED');
  assert.match(logs[0].message, /Not creating a duplicate.*ABC-8.*#5.*'old'/);
  assert.equal(s.db.getCreationIntent('JIRA_TO_FRESH', 'ABC-8', s.Y)!.integrationId, 'third');
});

test('fan-out: an issue linked through a same-site connection is not mirrored into another Freshworks account either', async t => {
  const s = sameSiteFixture(t, { newFresh: { platform: 'freshdesk', domain: 'other.freshdesk.com' } });
  s.db.saveSyncLink({ id: 'old-link', integrationId: 'old', jiraIssueId: '10', jiraIssueKey: 'ABC-6', freshTicketId: 5, lastSyncedAt: '' });

  assert.equal(await s.engine.handleJiraEvent(s.jiraEvent('new', 'ABC-6')), false);
  assert.equal(s.state.creates, 0);
  assert.match(s.logs('new')[0].message, /Not creating a duplicate/);
});

test('a trigger-filtered record gets no same-site skip', async t => {
  const s = sameSiteFixture(t, { newRule: { triggerFilters: { jiraFilters: { all: [{ field: 'summary', operator: 'CONTAINS', value: 'nomatch' }] } } as any } });
  s.db.saveSyncLink({ id: 'old-link', integrationId: 'old', jiraIssueId: '10', jiraIssueKey: 'ABC-7', freshTicketId: 5, lastSyncedAt: '' });

  assert.equal(await s.engine.handleJiraEvent(s.jiraEvent('new', 'ABC-7')), false);
  const logs = s.logs('new');
  assert.equal(logs.length, 1);
  assert.match(logs[0].message, /did not match trigger filters/);
});

test('an enabled copy of a rule on the same connections and project creates and writes nothing for the records the original links (JFSHD-121)', async t => {
  // The dashboard's Duplicate saves the copy disabled; this is the copy enabled unchanged, next to the enabled original.
  const s = sameSiteFixture(t, { oldEnabled: true });
  s.db.saveIntegration({ ...s.db.getIntegration('old')!, id: 'copy', name: 'old (copy)' });
  s.db.saveSyncLink({ id: 'old-link', integrationId: 'old', jiraIssueId: '10', jiraIssueKey: 'ABC-1', freshTicketId: 5, lastSyncedAt: '' });
  const clients = s.engine.getClients('copy');
  const writes: string[] = [];
  clients.freshClient.updateTicket = async (id: number) => { writes.push('updateTicket ' + id); return {}; };
  clients.jiraClient.updateIssue = async (key: string) => { writes.push('updateIssue ' + key); };
  const ticket = { id: 5, subject: 'Printer', description: '<p>x</p>', status: 2, priority: 2, responder_id: null, updated_at: '2026-01-01T00:00:00Z' };

  // A record the original creates after the copy exists is linked under the original too.
  assert.equal(await s.engine.handleJiraEvent(s.jiraEvent('old', 'ABC-2', { issueId: '12' })), true);
  assert.equal(s.state.creates, 1);
  writes.length = 0;

  assert.equal(await s.engine.handleJiraEvent(s.jiraEvent('copy', 'ABC-1')), false);
  assert.equal(await s.engine.handleFreshEvent({ ticket, integrationId: 'copy', triggerSource: 'POLLING' }), false);
  assert.equal(await s.engine.handleJiraEvent(s.jiraEvent('copy', 'ABC-2', { issueId: '12' })), false);
  assert.deepEqual([s.state.creates, s.state.issueCreates], [1, 0], 'the copy created nothing');
  assert.deepEqual(writes, [], 'the copy wrote nothing');
  assert.equal(s.db.getSyncLinkByJiraKey(s.X, 'ABC-1')!.integrationId, 'old');
  assert.equal(s.db.getSyncLinkByJiraKey(s.X, 'ABC-2')!.integrationId, 'old');
  assert.equal(s.db.getCreationIntent('JIRA_TO_FRESH', 'ABC-2', s.X)!.integrationId, 'old');
  assert.ok(!s.logs('copy').some(log => log.status === 'FAILED'));
  assert.deepEqual(s.alerts, []);
});

test('findSameSiteHolder matches only other connections to the same site', t => {
  const db = new AppDatabase(':memory:', { encryptionKey: 'connection-test-key' });
  t.after(() => db.close());
  const X = addJiraConnection(db, { name: 'Old Jira', config: { baseUrl: 'https://same.atlassian.net' } });
  const Y = addJiraConnection(db, { name: 'Service account', config: { baseUrl: 'https://SAME.atlassian.net/' } });
  const author = addJiraConnection(db, { name: 'Comment Author', config: { baseUrl: 'https://same.atlassian.net', email: 'author@example.com' } });
  const elsewhere = addJiraConnection(db, { config: { baseUrl: 'https://elsewhere.atlassian.net' } });
  const service = addFreshConnection(db, { config: { domain: 'a.freshservice.com' } });
  const service2 = addFreshConnection(db, { config: { domain: 'A.freshservice.com' } });
  const otherPlatform = addFreshConnection(db, { config: { platform: 'freshdesk', domain: 'a.freshservice.com' } });
  db.saveIntegration({ ...baseRule('old', { jiraConnectionId: X, freshConnectionId: service }), enabled: false });
  db.saveSyncLink({ id: 'old-link', integrationId: 'old', jiraIssueId: '10', jiraIssueKey: 'ABC-1', freshTicketId: 5, lastSyncedAt: '' });
  const raw: Database.Database = (db as any).db;
  assert.ok((raw.prepare('SELECT config FROM connections').all() as Array<{ config: string }>).every(row => row.config.startsWith('enc:v1:')));

  assert.deepEqual(db.sameSiteConnectionIds(Y).sort(), [X, author].sort());
  assert.deepEqual(db.findSameSiteHolder('JIRA', Y, 'ABC-1'), { integrationId: 'old', integrationName: 'old', connectionId: X,
    connectionName: 'Old Jira', linkId: 'old-link', jiraIssueKey: 'ABC-1', freshTicketId: 5 });
  assert.equal(db.findSameSiteHolder('JIRA', author, 'ABC-2', '10')?.linkId, 'old-link', 'a moved issue matches by its id');
  assert.equal(db.findSameSiteHolder('FRESH', service2, '5')?.linkId, 'old-link');
  assert.equal(db.findSameSiteHolder('JIRA', X, 'ABC-1'), null, 'never the connection itself; its siblings link nothing');
  assert.equal(db.findSameSiteHolder('JIRA', elsewhere, 'ABC-1'), null, 'another Jira site');
  assert.equal(db.findSameSiteHolder('FRESH', otherPlatform, '5'), null, 'the same domain on another platform');
  assert.equal(db.findSameSiteHolder('JIRA', '', 'ABC-1'), null, 'a legacy connection id');
  assert.equal(db.findSameSiteHolder('JIRA', 'missing', 'ABC-1'), null);

  // Intents: open ones before resolved ones; rejected ones never.
  const open = db.beginCreationIntent('JIRA_TO_FRESH', 'ABC-3', 'old', X);
  const held = db.findSameSiteHolder('JIRA', Y, 'ABC-3')!;
  assert.deepEqual([held.integrationId, held.connectionId, held.linkId, held.intent?.marker, held.intent?.result], ['old', X, undefined, open.marker, undefined]);
  db.setCreationIntentResult('JIRA_TO_FRESH', 'ABC-3', { id: 9 }, X);
  assert.equal(db.findSameSiteHolder('JIRA', Y, 'ABC-3')?.intent?.result, '9');
  db.beginCreationIntent('JIRA_TO_FRESH', 'ABC-3', 'old', author);
  assert.equal(db.findSameSiteHolder('JIRA', Y, 'ABC-3')?.intent?.result, undefined, 'an open intent is reported first');
  db.setCreationIntentRejected('JIRA_TO_FRESH', 'ABC-3', true, author);
  assert.equal(db.findSameSiteHolder('JIRA', Y, 'ABC-3')?.intent?.result, '9');
  db.beginCreationIntent('FRESH_TO_JIRA', '8', 'old', service);
  db.setCreationIntentResult('FRESH_TO_JIRA', '8', { id: '11', key: 'ABC-11' }, service);
  assert.equal(db.findSameSiteHolder('FRESH', service2, '8')?.intent?.result, 'ABC-11');

  // The record a resolved creation produced, through the creating rule's target connection when that is a sibling.
  const created = db.findSameSiteHolder('JIRA', Y, 'ABC-11')!;
  assert.deepEqual([created.integrationId, created.connectionId, created.linkId, created.intent?.direction, created.intent?.sourceId, created.intent?.result],
    ['old', X, undefined, 'FRESH_TO_JIRA', '8', 'ABC-11']);
  assert.equal(db.findSameSiteHolder('JIRA', author, 'MOVED-11', '11')?.intent?.sourceId, '8', 'a moved issue matches by its id');
  assert.equal(db.findSameSiteHolder('JIRA', X, 'ABC-11'), null, 'never through the connection itself');
  assert.equal(db.findSameSiteHolder('JIRA', elsewhere, 'ABC-11'), null, 'another Jira site');
  assert.equal(db.findSameSiteHolder('FRESH', service2, '9')?.intent?.sourceId, 'ABC-3');
  assert.equal(db.findSameSiteHolder('FRESH', service, '9'), null, 'never through the connection itself');
});

test('an unreadable connection of the same type counts as the same site', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const A = addJiraConnection(db, { name: 'Jira A' });
  const B = addJiraConnection(db, { name: 'Broken Jira' });
  const C = addJiraConnection(db, { name: 'Empty Jira' });
  const D = addJiraConnection(db, { name: 'Blank Jira' });
  const F = addFreshConnection(db);
  db.saveIntegration(baseRule('broken', { jiraConnectionId: B, freshConnectionId: F }));
  db.saveIntegration(baseRule('empty', { jiraConnectionId: C, freshConnectionId: F }));
  db.saveSyncLink({ id: 'broken-link', integrationId: 'broken', jiraIssueId: '10', jiraIssueKey: 'P-1', freshTicketId: 5, lastSyncedAt: '' });
  db.saveSyncLink({ id: 'empty-link', integrationId: 'empty', jiraIssueId: '20', jiraIssueKey: 'P-20', freshTicketId: 20, lastSyncedAt: '' });
  (db as any).db.prepare("UPDATE connections SET config = 'SECRET-TOKEN-123' WHERE id = ?").run(B);
  // Parses, but has no site.
  (db as any).db.prepare("UPDATE connections SET config = '{}' WHERE id = ?").run(C);
  // Parses and has the field, but an empty site.
  (db as any).db.prepare('UPDATE connections SET config = ? WHERE id = ?').run(JSON.stringify({ baseUrl: '  ', email: 'a', apiToken: 'x' }), D);

  assert.deepEqual(db.sameSiteConnectionIds(A).sort(), [B, C, D].sort());
  const holder = db.findSameSiteHolder('JIRA', A, 'P-1')!;
  assert.deepEqual(holder, { integrationId: 'broken', integrationName: 'broken', connectionId: B,
    connectionName: 'Broken Jira', linkId: 'broken-link', jiraIssueKey: 'P-1', freshTicketId: 5, siteUnknown: true });
  assert.match(describeSameSiteHolder('JIRA', 'P-1', holder),
    /through connection 'Broken Jira' \([^)]+\), whose configuration cannot be read, so it counts as the same Jira site; make connection 'Broken Jira' readable again first \(start the service with the SETTINGS_ENCRYPTION_KEY it was saved with, replace its configuration on the Connections tab, or restore the database from a backup\)$/);
  assert.equal(db.findSameSiteHolder('JIRA', A, 'P-2'), null);
  assert.deepEqual([db.findSameSiteHolder('JIRA', A, 'P-20')?.connectionName, db.findSameSiteHolder('JIRA', A, 'P-20')?.siteUnknown], ['Empty Jira', true]);

  // Its open and resolved creation intents.
  const open = db.beginCreationIntent('JIRA_TO_FRESH', 'P-3', 'broken', B);
  assert.deepEqual(db.findSameSiteHolder('JIRA', A, 'P-3'), { integrationId: 'broken', integrationName: 'broken', connectionId: B,
    connectionName: 'Broken Jira', intent: { direction: 'JIRA_TO_FRESH', sourceId: 'P-3', marker: open.marker, result: undefined }, siteUnknown: true });
  db.setCreationIntentResult('JIRA_TO_FRESH', 'P-3', { id: 9 }, B);
  assert.deepEqual([db.findSameSiteHolder('JIRA', A, 'P-3')?.intent?.result, db.findSameSiteHolder('JIRA', A, 'P-3')?.siteUnknown], ['9', true]);

  // A record its rule created from a Freshworks ticket (a resolved intent of the opposite direction).
  const created = db.beginCreationIntent('FRESH_TO_JIRA', '8', 'broken', F);
  db.setCreationIntentResult('FRESH_TO_JIRA', '8', { id: '11', key: 'P-11' }, F);
  const createdHolder = db.findSameSiteHolder('JIRA', A, 'P-11')!;
  assert.deepEqual(createdHolder, { integrationId: 'broken', integrationName: 'broken', connectionId: B,
    connectionName: 'Broken Jira', intent: { direction: 'FRESH_TO_JIRA', sourceId: '8', marker: created.marker, result: 'P-11' }, siteUnknown: true });
  assert.match(describeSameSiteHolder('JIRA', 'P-11', createdHolder),
    /was created from Freshworks ticket #8 by integration 'broken' \(broken\) through connection 'Broken Jira' \([^)]+\), whose configuration cannot be read.*; make connection 'Broken Jira' readable again first/);
});

test('creation intents and synced sub-tasks are scoped by connection', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const one = saveConnectedIntegration(db, baseRule('one', { jiraConnectionId: '', freshConnectionId: '' }));
  const two = saveConnectedIntegration(db, baseRule('two', { jiraConnectionId: '', freshConnectionId: '' }));
  const a = db.beginCreationIntent('JIRA_TO_FRESH', 'ABC-1', 'one', one.jiraConnectionId);
  const b = db.beginCreationIntent('JIRA_TO_FRESH', 'ABC-1', 'two', two.jiraConnectionId);
  assert.notEqual(a.marker, b.marker);
  assert.equal(db.getCreationIntent('JIRA_TO_FRESH', 'ABC-1', one.jiraConnectionId)!.integrationId, 'one');
  assert.equal(db.getCreationIntent('JIRA_TO_FRESH', 'ABC-1', two.jiraConnectionId)!.integrationId, 'two');
  assert.equal(db.getCreationIntent('JIRA_TO_FRESH', 'ABC-1', '')?.integrationId, undefined);
  db.setCreationIntentResult('JIRA_TO_FRESH', 'ABC-1', { id: 5 }, one.jiraConnectionId);
  assert.equal(db.getCreationIntent('JIRA_TO_FRESH', 'ABC-1', two.jiraConnectionId)!.remoteResult, undefined);

  // The same sub-task key and the same Freshworks task id may exist under two links.
  db.saveSyncLink({ id: 'l1', integrationId: 'one', jiraIssueId: '1', jiraIssueKey: 'ABC-1', freshTicketId: 5, lastSyncedAt: '' });
  db.saveSyncLink({ id: 'l2', integrationId: 'two', jiraIssueId: '1', jiraIssueKey: 'ABC-1', freshTicketId: 5, lastSyncedAt: '' });
  for (const syncLinkId of ['l1', 'l2']) {
    db.saveSyncedTask({ id: `task-${syncLinkId}`, syncLinkId, jiraSubtaskKey: 'ABC-2', freshTaskId: 9, freshTicketId: 5, status: '1', lastSyncedAt: '' });
  }
  assert.equal(db.getSyncedTaskByJiraKey('ABC-2', one.jiraConnectionId)!.syncLinkId, 'l1');
  assert.equal(db.getSyncedTaskByJiraKey('ABC-2', two.jiraConnectionId)!.syncLinkId, 'l2');
  assert.equal(db.getSyncedTaskByFreshId(5, 9, 'l2')!.id, 'task-l2');
});

// ---------------------------------------------------------------------------------------------
// Clients
// ---------------------------------------------------------------------------------------------

test('getClients returns one cached client per connection and null for an integration without usable connections', t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const engine = new SyncEngine(db);
  const jiraA = addJiraConnection(db, { config: { baseUrl: 'https://a.atlassian.net' } });
  const jiraB = addJiraConnection(db, { config: { baseUrl: 'https://b.atlassian.net' } });
  const service = addFreshConnection(db, { config: { domain: 'a.freshservice.com' } });
  const desk = addFreshConnection(db, { config: { platform: 'freshdesk', domain: 'a.freshdesk.com' } });
  db.saveIntegration(baseRule('one', { jiraConnectionId: jiraA, freshConnectionId: service }));
  db.saveIntegration(baseRule('two', { jiraConnectionId: jiraA, freshConnectionId: desk }));
  db.saveIntegration(baseRule('three', { jiraConnectionId: jiraB, freshConnectionId: service }));
  db.saveIntegration({ ...legacyRule('legacy'), enabled: true });

  const one = engine.getClients('one')!;
  const two = engine.getClients('two')!;
  const three = engine.getClients('three')!;
  assert.deepEqual([one.jiraConnectionId, one.freshConnectionId], [jiraA, service]);
  assert.equal(engine.getClients('one')!.jiraClient, one.jiraClient, 'cached between calls');
  assert.equal(engine.getClients('one')!.freshClient, one.freshClient);
  assert.equal(two.jiraClient, one.jiraClient, 'integrations sharing a Jira connection share its client (and editmeta cache)');
  assert.notEqual(two.freshClient, one.freshClient);
  assert.equal(three.freshClient, one.freshClient);
  assert.notEqual(three.jiraClient, one.jiraClient);

  // Changing one connection replaces only its client.
  addJiraConnection(db, { id: jiraA, config: { baseUrl: 'https://a.atlassian.net', apiToken: 'rotated' } });
  assert.notEqual(engine.getClients('one')!.jiraClient, one.jiraClient);
  assert.equal(engine.getClients('three')!.jiraClient, three.jiraClient);
  assert.equal(engine.getClients('one')!.freshClient, one.freshClient);

  assert.equal(engine.getClients('legacy'), null, 'an unassigned integration has no clients');
  assert.equal(engine.getClients('missing'), null);
  // A connection of the wrong type in a slot is unusable.
  (db as any).db.prepare('UPDATE integrations SET jira_connection_id = ? WHERE id = ?').run(service, 'one');
  assert.equal(engine.getClients('one'), null);
});

// ---------------------------------------------------------------------------------------------
// Polling
// ---------------------------------------------------------------------------------------------

test('polling skips an integration without connections, records why, and still polls the assigned ones', async t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const ids = addConnections(db);
  db.saveIntegration({ ...legacyRule('legacy'), enabled: true });
  db.saveIntegration(baseRule('assigned', ids));
  const searched: string[] = [];
  const engine: any = new SyncEngine(db);
  const resolveClients = engine.getClients.bind(engine);
  engine.getClients = (integrationId: string) => {
    const clients = resolveClients(integrationId);
    return clients && { ...clients,
      jiraClient: { searchIssues: async (jql: string) => { searched.push(jql); return { issues: [{ key: 'ABC-1' }], isLast: true }; } },
      freshClient: { getUpdatedTickets: async () => [] } };
  };
  await new PollingService(db, engine).runOnce();

  const states = db.getPollingStates();
  const legacy = states.filter(state => state.integrationId === 'legacy');
  assert.deepEqual(legacy.map(state => state.direction).sort(), ['FRESH_TO_JIRA', 'JIRA_TO_FRESH']);
  assert.ok(legacy.every(state => state.lastError === 'No Jira/Freshworks connection assigned' && !state.lastCompletedAt));
  const assigned = states.filter(state => state.integrationId === 'assigned');
  assert.equal(assigned.length, 2);
  assert.ok(assigned.every(state => state.lastCompletedAt && !state.lastError));
  assert.equal(searched.length, 1);
  assert.ok(searched[0].includes('"ABC"'));
  const queued = (db as any).db.prepare('SELECT payload FROM queue_jobs').all().map((row: any) => JSON.parse(row.payload).integrationId);
  assert.ok(queued.length > 0 && queued.every((id: string) => id === 'assigned'), 'nothing is queued for the unassigned integration');
});

test('polling backs off an unchanged connection error and records it again after expiry or a reason change', async t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const rule = { ...legacyRule('legacy'), enabled: true };
  db.saveIntegration(rule);
  const writes = t.mock.method(db, 'failPollingCycle');
  const polling = new PollingService(db, new SyncEngine(db));
  const unassigned = 'No Jira/Freshworks connection assigned';
  const unavailable = 'Jira or Freshworks connection is unavailable';

  await polling.runOnce(new Date('2026-11-14T12:00:00Z'));
  const initial = db.getPollingStates();
  assert.deepEqual(initial.map(state => state.direction).sort(), ['FRESH_TO_JIRA', 'JIRA_TO_FRESH']);
  for (const state of initial) {
    assert.equal(state.lastError, unassigned);
    assert.equal(state.nextRunAt, '2026-11-14T12:01:00.000Z');
  }
  assert.equal(writes.mock.callCount(), 2);

  await polling.runOnce(new Date('2026-11-14T12:00:30Z'));
  assert.equal(writes.mock.callCount(), 2);
  assert.deepEqual(db.getPollingStates(), initial);

  await polling.runOnce(new Date('2026-11-14T12:01:01Z'));
  assert.equal(writes.mock.callCount(), 4);
  for (const state of db.getPollingStates()) {
    assert.equal(state.lastError, unassigned);
    assert.equal(state.nextRunAt, '2026-11-14T12:02:01.000Z');
  }

  const ids = addConnections(db);
  db.saveIntegration({ ...rule, ...ids });
  const raw: Database.Database = (db as any).db;
  raw.prepare('DELETE FROM connections WHERE id = ?').run(ids.freshConnectionId);
  await polling.runOnce(new Date('2026-11-14T12:01:30Z'));
  assert.equal(writes.mock.callCount(), 6);
  const changed = db.getPollingStates();
  for (const state of changed) {
    assert.equal(state.lastError, unavailable);
    assert.equal(state.nextRunAt, '2026-11-14T12:02:30.000Z');
  }

  await polling.runOnce(new Date('2026-11-14T12:01:45Z'));
  assert.equal(writes.mock.callCount(), 6);
  assert.deepEqual(db.getPollingStates(), changed);
});

test('Freshworks polling discovers a ticket whose ID is already linked on another connection', async t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const jiraConnectionId = addJiraConnection(db);
  const freshA = addFreshConnection(db, { config: { domain: 'a.freshservice.com' } });
  const freshB = addFreshConnection(db, { config: { domain: 'b.freshservice.com' } });
  db.saveIntegration({ ...baseRule('a', { jiraConnectionId, freshConnectionId: freshA }), direction: 'FRESH_TO_JIRA' });
  db.saveIntegration({ ...baseRule('b', { jiraConnectionId, freshConnectionId: freshB }), direction: 'FRESH_TO_JIRA' });
  db.saveSyncLink({ id: 'link-a', integrationId: 'a', jiraIssueId: '1', jiraIssueKey: 'ABC-1', freshTicketId: 5, lastSyncedAt: '' });

  const engine = new SyncEngine(db);
  t.mock.method(engine.getClients('a')!.freshClient, 'getUpdatedTickets', async () => []);
  const discoverB = t.mock.method(engine.getClients('b')!.freshClient, 'getUpdatedTickets', async () => [{ id: 5 }]);
  await new PollingService(db, engine).runOnce();

  assert.equal(discoverB.mock.callCount(), 1);
  const queued = ((db as any).db.prepare('SELECT payload FROM queue_jobs').all() as Array<{ payload: string }>)
    .map(row => JSON.parse(row.payload))
    .filter(payload => payload.integrationId === 'b');
  assert.deepEqual(queued, [{ integrationId: 'b', direction: 'FRESH_TO_JIRA', freshTicketId: 5 }]);
});

test('polling records an unavailable assigned connection and queues no work for the integration', async t => {
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());
  const ids = addConnections(db);
  db.saveIntegration(baseRule('unavailable', ids));
  (db as any).db.prepare('DELETE FROM connections WHERE id = ?').run(ids.freshConnectionId);
  assert.equal(db.getIntegration('unavailable')?.freshConnectionId, ids.freshConnectionId);

  await new PollingService(db, new SyncEngine(db)).runOnce();

  const states = db.getPollingStates().filter(state => state.integrationId === 'unavailable');
  assert.deepEqual(states.map(state => state.direction).sort(), ['FRESH_TO_JIRA', 'JIRA_TO_FRESH']);
  for (const state of states) {
    assert.equal(state.lastError, 'Jira or Freshworks connection is unavailable');
    assert.ok(!state.lastCompletedAt);
  }
  assert.deepEqual((db as any).db.prepare('SELECT id FROM queue_jobs').all(), []);
});

test('a Freshworks connection keeps a time zone of dates until it is removed, and refuses an unknown one (JFSHD-206)', async t => {
  const f = await fixture(t);
  stubProviders(t);
  const created = await f.call('POST', '/api/connections', freshBody({ dateTimezone: 'europe/copenhagen' }));
  assert.equal(created.statusCode, 201, created.body);
  const { id, config } = created.json().connection;
  assert.equal(config.dateTimezone, 'Europe/Copenhagen', 'in the letter case of the runtime');
  const put = (over: object) => f.call('PUT', `/api/connections/${id}`, { config: { platform: 'freshservice', domain: 'a.freshservice.com', ...over } });

  assert.equal((await put({})).json().connection.config.dateTimezone, 'Europe/Copenhagen', 'absent keeps it');
  const refused = await put({ dateTimezone: '+02:00' });
  assert.equal(refused.statusCode, 400);
  assert.ok(refused.json().details.fields['config.dateTimezone'][0].includes('IANA'));
  assert.equal(f.db.getFreshConnectionConfig(id)!.dateTimezone, 'Europe/Copenhagen');
  for (const removed of ['', null]) {
    assert.equal((await put({ dateTimezone: 'Europe/Kyiv' })).json().connection.config.dateTimezone, 'Europe/Kyiv');
    assert.equal((await put({ dateTimezone: removed })).statusCode, 200);
    assert.equal(Object.hasOwn(f.db.getFreshConnectionConfig(id)!, 'dateTimezone'), false, JSON.stringify(removed));
  }
  const without = await f.call('POST', '/api/connections', freshBody({ dateTimezone: '' }));
  assert.equal(without.statusCode, 201);
  assert.equal(Object.hasOwn(f.db.getFreshConnectionConfig(without.json().connection.id)!, 'dateTimezone'), false);
});
