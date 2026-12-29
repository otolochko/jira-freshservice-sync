import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import type Database from 'better-sqlite3';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase } from '../db/database.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import { JiraClient } from '../services/jira/jiraClient.js';
import { FreshClient } from '../services/freshservice/freshClient.js';
import { AUDITED_ROUTES, READ_ONLY_POSTS, adminActor } from '../services/http/adminAudit.js';
import { SESSION_COOKIE_NAME, hashSessionToken } from '../services/http/sessionAuth.js';
import type { AdminAuditEntry, AdminAuditPage } from '../types/index.js';

const TOKEN = 'audit-management-token';
const admin = { authorization: `Bearer ${TOKEN}` };
const browser = { host: 'localhost:3000', origin: 'http://localhost:3000' };

async function fixture(options: { insecure?: boolean; encryptionKey?: string; trustProxy?: boolean; routes?: string[] } = {}) {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  // Insecure local mode applies only without a management token.
  if (options.insecure) delete process.env.MANAGEMENT_API_TOKEN;
  else process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = options.insecure ? 'true' : 'false';
  const app = Fastify({ trustProxy: options.trustProxy ?? false });
  if (options.routes) {
    const routes = options.routes;
    app.addHook('onRoute', route => { for (const method of [route.method].flat()) routes.push(`${method} ${route.url}`); });
  }
  const db = new AppDatabase(':memory:', { encryptionKey: options.encryptionKey });
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService: new AlertService(db) });
  await app.ready();
  const audit = async (query = '') => {
    const response = await app.inject({ url: `/api/audit/admin${query}`, headers: admin });
    return { status: response.statusCode, body: response.json() as AdminAuditPage & { error?: string } };
  };
  const all = async (): Promise<AdminAuditEntry[]> => (await audit('?limit=200')).body.entries;
  return {
    app, db, audit, all,
    raw: (db as any).db as Database.Database,
    async close() {
      await app.close();
      db.close();
      for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
        if (value === undefined) delete process.env[name!];
        else process.env[name!] = value;
      }
    }
  };
}

function stubProviders(t: TestContext) {
  t.mock.method(JiraClient.prototype, 'testConnection', async () => ({ success: true, user: { accountId: 'jira-bot' } }));
  t.mock.method(FreshClient.prototype, 'testConnection', async () => ({ success: true, agent: { id: 42 } }));
}

const cookieOf = (setCookie: string | string[] | undefined): string => {
  const raw = [setCookie].flat()[0]!;
  return raw.split(';')[0].slice(SESSION_COOKIE_NAME.length + 1);
};

test('every non-GET route is either audited or listed as read-only, and both lists name registered routes only', async () => {
  const routes: string[] = [];
  const f = await fixture({ routes });
  try {
    const mutations = routes.filter(route => !/^(GET|HEAD|OPTIONS) /.test(route)).map(route => route.replace(' /api/', ' /'));
    assert.ok(mutations.length > 30, 'the routes were enumerated');
    const unlisted = mutations.filter(route => !(route in AUDITED_ROUTES) && !READ_ONLY_POSTS.has(route));
    assert.deepEqual(unlisted, [], 'add the route to AUDITED_ROUTES or READ_ONLY_POSTS in src/services/http/adminAudit.ts');
    const stale = [...Object.keys(AUDITED_ROUTES), ...READ_ONLY_POSTS].filter(route => !mutations.includes(route));
    assert.deepEqual(stale, []);
    assert.deepEqual([...READ_ONLY_POSTS].sort(), ['POST /connections/:id/diagnostics', 'POST /connections/:id/test', 'POST /integrations/:id/links/bulk/check', 'POST /integrations/:id/preview', 'POST /integrations/apply/dry-run',
      'POST /integrations/auto-map', 'POST /integrations/preview-bulk', 'POST /integrations/preview-bulk/records', 'POST /integrations/preview-draft', 'POST /integrations/routing-check', 'POST /jira/jql/test', 'POST /migration/dry-run', 'POST /notifications/:id/test', 'POST /notifications/test', 'POST /settings/maintenance/windows/preview']);
  } finally { await f.close(); }
});

test('bearer requests are recorded with their outcome, refused ones included; read-only and refused-by-auth requests are not', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/settings/retention', headers: admin, payload: { logsDays: 10 } })).statusCode, 200);
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/settings/retention', headers: admin, payload: { logsDays: 0 } })).statusCode, 400);
    assert.equal((await f.app.inject({ method: 'DELETE', url: '/api/connections/nope', headers: admin })).statusCode, 404);
    // Read-only POSTs, GETs, and requests the auth hook refuses write nothing.
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/integrations/auto-map', headers: admin, payload: {} })).statusCode, 400);
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/migration/dry-run', headers: admin, payload: {} })).statusCode, 400);
    assert.equal((await f.app.inject({ url: '/api/integrations', headers: admin })).statusCode, 200);
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/settings/retention', payload: { logsDays: 5 } })).statusCode, 401);
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/settings/retention', headers: { authorization: 'Bearer wrong' }, payload: { logsDays: 5 } })).statusCode, 401);
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/login', headers: browser, payload: { token: 'wrong' } })).statusCode, 401);
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/nowhere', headers: admin })).statusCode, 404);

    const entries = await f.all();
    assert.deepEqual(entries.map(entry => [entry.action, entry.resourceType, entry.resourceId, entry.outcome]), [
      ['connection.delete', 'connection', 'nope', 404],
      ['settings.retention.update', 'settings', null, 400],
      ['settings.retention.update', 'settings', null, 200]
    ]);
    assert.ok(entries.every(entry => entry.actor === 'management-token' && entry.authMode === 'bearer' && entry.ipAddress === '127.0.0.1'));
    assert.deepEqual(entries[2].summary, { logsDays: 10 });
    assert.equal(entries[1].summary, null, 'a body refused by validation adds no summary');
    assert.match(entries[0].createdAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  } finally { await f.close(); }
});

test('session requests record a prefix of the session hash; login and logout are recorded, a failed login is not', async () => {
  const f = await fixture();
  try {
    const login = await f.app.inject({ method: 'POST', url: '/api/login', headers: browser, payload: { token: TOKEN } });
    assert.equal(login.statusCode, 200);
    const cookie = cookieOf(login.headers['set-cookie']);
    const actor = `session:${hashSessionToken(cookie).slice(0, 8)}`;
    assert.equal(adminActor('session', hashSessionToken(cookie)), actor);
    const headers = { ...browser, cookie: `${SESSION_COOKIE_NAME}=${cookie}` };
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/settings/maintenance', headers, payload: { paused: true } })).statusCode, 200);
    // A cross-origin cookie request is refused by the auth hook: not recorded.
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/settings/maintenance', headers: { ...headers, origin: 'https://evil.example' }, payload: { paused: false } })).statusCode, 403);
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/logout', headers })).statusCode, 200);
    // Logging out again (no session left) and logging out with an invented cookie record nothing.
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/logout', headers })).statusCode, 200);
    assert.equal((await f.app.inject({ method: 'POST', url: '/api/logout', headers: { ...browser, cookie: `${SESSION_COOKIE_NAME}=invented` } })).statusCode, 200);

    const entries = await f.all();
    assert.deepEqual(entries.map(entry => [entry.action, entry.actor, entry.authMode, entry.outcome]), [
      ['session.logout', actor, 'session', 200],
      ['settings.maintenance.update', actor, 'session', 200],
      ['session.login', actor, 'session', 200]
    ]);
    assert.ok(!JSON.stringify(entries).includes(cookie.slice(0, 8)), 'no part of the raw cookie');
    assert.ok(!JSON.stringify(f.raw.prepare('SELECT * FROM admin_audit_logs').all()).includes(hashSessionToken(cookie)), 'never the whole hash');
  } finally { await f.close(); }
});

test('insecure local mode and the client address behind a trusted proxy', async () => {
  const local = await fixture({ insecure: true });
  try {
    await local.app.inject({ method: 'POST', url: '/api/settings/retention', payload: { logsDays: 7 } });
    const [entry] = await local.all();
    assert.deepEqual([entry.actor, entry.authMode], ['insecure-local', 'insecure_local']);
    // A rule saved in this mode records the same actor on its revision.
    await local.app.inject({ method: 'POST', url: '/api/integrations', payload: { id: 'r', jiraProjectKey: 'P', jiraIssueType: 'Task', enabled: false } });
    assert.equal(local.db.getIntegrationRevision('r', 1)?.actor, 'insecure-local');
  } finally { await local.close(); }

  const proxied = await fixture({ trustProxy: true });
  try {
    await proxied.app.inject({ method: 'POST', url: '/api/settings/retention', headers: { ...admin, 'x-forwarded-for': '203.0.113.9' }, payload: { logsDays: 7 } });
    assert.equal((await proxied.all())[0].ipAddress, '203.0.113.9');
  } finally { await proxied.close(); }
});

test('rule writes are audited with their revision, and the list pages and filters', async () => {
  const f = await fixture();
  try {
    const save = (payload: Record<string, unknown>) => f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload });
    // The day is read here and again before the date filter: SQLite stamps the rows (CURRENT_TIMESTAMP) in between,
    // and UTC midnight can pass, so the filter spans both days.
    const firstDay = new Date().toISOString().slice(0, 10);
    await save({ id: 'r1', jiraProjectKey: 'P', jiraIssueType: 'Task', enabled: false });
    await save({ id: 'r1', jiraProjectKey: 'P', jiraIssueType: 'Task', enabled: false, name: 'Renamed' });
    await save({ id: 'r1', jiraProjectKey: 'P', jiraIssueType: 'Task', enabled: false, name: 'Renamed' });
    await f.app.inject({ method: 'POST', url: '/api/integrations/r1/revisions/1/rollback', headers: admin });
    await f.app.inject({ method: 'DELETE', url: '/api/integrations/r1', headers: admin });
    const created = await save({ jiraProjectKey: 'Q', jiraIssueType: 'Task', enabled: false });
    const newId = created.json().integration.id;

    const entries = await f.all();
    assert.deepEqual(entries.map(entry => [entry.action, entry.resourceId, entry.summary]), [
      ['integration.save', newId, { name: 'Q ⟷ Freshworks', revision: 1, kind: 'CREATE', changed: [] }],
      ['integration.delete', 'r1', { revision: 4 }],
      // `version` is the path parameter (the revision restored); `revision` the one the rollback recorded.
      ['integration.rollback', 'r1', { version: '1', revision: 3, name: 'P ⟷ Freshworks', kind: 'ROLLBACK', changed: ['Rule name'], restoredVersion: 1 }],
      ['integration.save', 'r1', { name: 'Renamed', revision: 2, unchanged: true }],
      ['integration.save', 'r1', { name: 'Renamed', revision: 2, kind: 'UPDATE', changed: ['Rule name'] }],
      ['integration.save', 'r1', { name: 'P ⟷ Freshworks', revision: 1, kind: 'CREATE', changed: [] }]
    ]);

    const first = await f.audit('?limit=2');
    assert.equal(first.body.entries.length, 2);
    assert.ok(first.body.nextCursor);
    const second = await f.audit(`?limit=2&cursor=${first.body.nextCursor}`);
    const third = await f.audit(`?limit=2&cursor=${second.body.nextCursor}`);
    assert.deepEqual([...first.body.entries, ...second.body.entries, ...third.body.entries].map(entry => entry.id), entries.map(entry => entry.id));
    assert.equal(third.body.nextCursor, null);

    assert.equal((await f.audit('?action=integration.save')).body.entries.length, 4);
    assert.equal((await f.audit('?resourceType=integration&resourceId=r1')).body.entries.length, 5);
    assert.equal((await f.audit('?actor=management-token&action=integration.delete')).body.entries.length, 1);
    assert.equal((await f.audit('?actor=session:00000000')).body.entries.length, 0);
    assert.equal((await f.audit('?action=&actor=&from=&to=')).body.entries.length, 6, 'blank filters are absent');
    const lastDay = new Date().toISOString().slice(0, 10);
    assert.equal((await f.audit(`?from=${firstDay}&to=${lastDay}`)).body.entries.length, 6);
    assert.equal((await f.audit('?to=2000-01-01')).body.entries.length, 0);
    for (const query of ['?limit=0', '?limit=201', '?cursor=0', '?other=x', '?from=2026-02-30', `?from=${lastDay}&to=2000-01-01`]) {
      assert.equal((await f.audit(query)).status, 400, query);
    }
  } finally { await f.close(); }
});

test('a declarative apply is audited with its counts and the ids it saved, a refused one with the refused slugs, and its dry run never (JFSHD-165)', async () => {
  const f = await fixture();
  try {
    const apply = (integrations: unknown[], dryRun = false) => f.app.inject({ method: 'POST', url: `/api/integrations/apply${dryRun ? '/dry-run' : ''}`, headers: admin,
      payload: { format: 'jira-fresh-sync-hub/integrations', version: 1, integrations } });
    const rules = [{ slug: 'desk', name: 'Desk', jiraProjectKey: 'D', jiraIssueType: 'Task' }, { slug: 'ops', name: 'Ops', jiraProjectKey: 'O', jiraIssueType: 'Task' }];
    const refused = { ...rules[0], slug: 'bad', name: 'Bad', jiraConnectionName: 'Missing connection' };
    // The dry run is a read-only POST: never recorded, whatever it answers.
    assert.equal((await apply(rules, true)).statusCode, 200);
    assert.equal((await apply([...rules, refused], true)).statusCode, 409);
    assert.equal((await apply([{ name: 'No slug', jiraProjectKey: 'D', jiraIssueType: 'Task' }], true)).statusCode, 400);
    assert.deepEqual(await f.all(), []);

    const created = await apply(rules);
    assert.equal(created.statusCode, 200, created.body);
    const ids = created.json().results.map((result: { integrationId: string }) => result.integrationId);
    assert.equal((await apply(rules)).statusCode, 200);
    assert.equal((await apply([{ ...rules[0], name: 'Desk renamed' }, rules[1], refused])).statusCode, 409);
    assert.equal((await apply([{ name: 'No slug', jiraProjectKey: 'D', jiraIssueType: 'Task' }])).statusCode, 400);

    const entries = await f.all();
    assert.deepEqual(entries.map(entry => [entry.action, entry.resourceType, entry.resourceId, entry.outcome, entry.summary]), [
      ['integration.apply', 'integration', null, 400, null],
      ['integration.apply', 'integration', null, 409, { count: 3, create: 1, update: 1, unchanged: 1, refused: ['bad'] }],
      ['integration.apply', 'integration', null, 200, { count: 2, create: 0, update: 0, unchanged: 2, integrationIds: [] }],
      ['integration.apply', 'integration', null, 200, { count: 2, create: 2, update: 0, unchanged: 0, integrationIds: ids }]
    ]);
    assert.ok(entries.every(entry => entry.actor === 'management-token' && entry.authMode === 'bearer'));
    // Counts, ids and slugs only: nothing of a rule's settings or of the body.
    assert.doesNotMatch(JSON.stringify(entries), /Desk renamed|Missing connection|No slug/);
    // The rules apply created record the APPLY revision with the same actor.
    assert.deepEqual(ids.map((id: string) => [f.db.getIntegrationRevision(id, 1)?.kind, f.db.getIntegrationRevision(id, 1)?.actor]),
      [['APPLY', 'management-token'], ['APPLY', 'management-token']]);
  } finally { await f.close(); }
});

const SECRETS = {
  jiraToken: 'FAKE-AUDIT-JIRA-TOKEN-1234567890',
  jiraToken2: 'FAKE-AUDIT-JIRA-TOKEN-ROTATED-0987',
  freshKey: 'FAKE-AUDIT-FRESH-KEY-0987654321',
  freshKey2: 'FAKE-AUDIT-FRESH-KEY-ROTATED-1357',
  webhook: 'https://hooks.example.com/services/FAKE-AUDIT-WEBHOOK-ABCDEF',
  webhook2: 'https://hooks.example.com/services/FAKE-AUDIT-WEBHOOK-UVWXYZ',
  legacyWebhook: 'https://hooks.example.com/services/FAKE-AUDIT-LEGACY-HOOK',
  opsgenieKey: 'FAKE-AUDIT-OPSGENIE-KEY-24680',
  signingSecret: 'FAKE-AUDIT-SIGNING-SECRET-13579',
  email: 'audit-bot@example.com'
};

for (const encrypted of [false, true]) {
  test(`neither the admin audit log nor the rule history holds a secret (${encrypted ? 'encrypted' : 'plaintext'} storage)`, async t => {
    stubProviders(t);
    const f = await fixture({ encryptionKey: encrypted ? 'audit-test-encryption-key' : undefined });
    try {
      const call = async (method: 'POST' | 'PUT', url: string, payload: unknown, expected = 200) => {
        const response = await f.app.inject({ method, url, headers: admin, payload: payload as object });
        assert.equal(response.statusCode, expected, `${method} ${url}: ${response.body}`);
        return response.json();
      };
      const jira = await call('POST', '/api/connections', { type: 'jira', name: 'Jira', config: { baseUrl: 'https://audit.atlassian.net', email: SECRETS.email, apiToken: SECRETS.jiraToken } }, 201);
      const fresh = await call('POST', '/api/connections', { type: 'fresh', name: 'Fresh', config: { platform: 'freshservice', domain: 'audit.freshservice.com', apiKey: SECRETS.freshKey } }, 201);
      await call('PUT', `/api/connections/${jira.connection.id}`, { name: 'Jira 2', config: { baseUrl: 'https://audit.atlassian.net', email: SECRETS.email, apiToken: SECRETS.jiraToken2 } });
      await call('PUT', `/api/connections/${jira.connection.id}`, { config: { baseUrl: 'https://audit.atlassian.net', email: SECRETS.email, apiToken: '' } });
      await call('PUT', `/api/connections/${fresh.connection.id}`, { config: { platform: 'freshservice', domain: 'audit.freshservice.com', apiKey: SECRETS.freshKey2 } });
      const slack = await call('POST', '/api/notifications', { name: 'Slack', enabled: true, channel: 'SLACK', webhookUrl: SECRETS.webhook }, 201);
      await call('PUT', `/api/notifications/${slack.id}`, { name: 'Slack', enabled: true, channel: 'SLACK', webhookUrl: SECRETS.webhook2 });
      await call('PUT', `/api/notifications/${slack.id}`, { name: 'Slack', enabled: false, channel: 'SLACK', webhookUrl: '' });
      await call('POST', '/api/notifications', { name: 'Ops', enabled: true, channel: 'OPSGENIE', apiKey: SECRETS.opsgenieKey }, 201);
      const hook = await call('POST', '/api/notifications', { name: 'Hook', enabled: true, channel: 'GENERIC_WEBHOOK', webhookUrl: SECRETS.webhook, signingSecret: SECRETS.signingSecret }, 201);
      await call('PUT', `/api/notifications/${hook.id}`, { name: 'Hook', enabled: true, channel: 'GENERIC_WEBHOOK', webhookUrl: '', signingSecret: '' });
      // Refused requests carrying secrets are recorded too, still without them.
      await call('POST', '/api/notifications', { name: 'Bad', enabled: true, channel: 'GENERIC_WEBHOOK', webhookUrl: SECRETS.webhook, signingSecret: 'short' }, 400);
      await call('POST', '/api/settings/notifications', { enabled: true, channel: 'SLACK', webhookUrl: SECRETS.legacyWebhook });
      const rule = { id: 'r1', jiraProjectKey: 'P', jiraIssueType: 'Task', jiraConnectionId: jira.connection.id, freshConnectionId: fresh.connection.id };
      await call('POST', '/api/integrations', rule);
      await call('POST', '/api/integrations', { ...rule, name: 'Second', changeNote: 'renamed' });

      const entries = await f.all();
      const connectionUpdates = entries.filter(entry => entry.action === 'connection.update').map(entry => entry.summary).reverse();
      assert.deepEqual(connectionUpdates, [
        { name: 'Jira 2', type: 'jira', site: 'https://audit.atlassian.net', apiToken: 'replaced' },
        { name: 'Jira 2', type: 'jira', site: 'https://audit.atlassian.net', apiToken: 'kept' },
        { name: 'Fresh', type: 'fresh', site: 'audit.freshservice.com', apiKey: 'replaced' }
      ]);
      const created = entries.find(entry => entry.action === 'connection.create' && entry.resourceId === jira.connection.id);
      assert.deepEqual(created?.summary, { name: 'Jira', type: 'jira', site: 'https://audit.atlassian.net', apiToken: 'set' });
      const hookUpdate = entries.find(entry => entry.action === 'notification.update' && entry.resourceId === hook.id);
      assert.deepEqual(hookUpdate?.summary, { name: 'Hook', channel: 'GENERIC_WEBHOOK', enabled: true, webhookUrl: 'kept', signingSecret: 'kept' });
      assert.ok(entries.some(entry => entry.action === 'notification.create' && entry.outcome === 400));

      const bodies = [
        (await f.app.inject({ url: '/api/audit/admin?limit=200', headers: admin })).body,
        (await f.app.inject({ url: '/api/integrations/r1/revisions', headers: admin })).body,
        JSON.stringify(f.raw.prepare('SELECT * FROM admin_audit_logs').all()),
        JSON.stringify(f.raw.prepare('SELECT * FROM integration_revisions').all())
      ].join('\n');
      for (const secret of Object.values(SECRETS)) assert.ok(!bodies.includes(secret), `leaked ${secret}`);
      for (const fragment of ['FAKE-AUDIT', 'hooks.example.com', TOKEN]) assert.ok(!bodies.includes(fragment), `leaked ${fragment}`);
    } finally { await f.close(); }
  });
}

test('folder and tag writes are audited with their action, resource and summary, a refused request with its outcome, and never with a request body (JFSHD-179)', async () => {
  const f = await fixture();
  try {
    const call = (method: 'POST' | 'PUT' | 'DELETE', url: string, payload?: Record<string, unknown>) =>
      f.app.inject({ method, url: `/api${url}`, headers: admin, ...(payload && { payload }) });
    const save = (payload: Record<string, unknown>) => call('POST', '/integrations', payload);
    const folderOf = async (name: string): Promise<string> => (await call('POST', '/rule-folders', { name })).json().folder.id;

    const acme = await folderOf('  Acme   Corp ');                                                   // rule_folder.create 201
    assert.equal((await call('POST', '/rule-folders', { name: 'ACME CORP' })).statusCode, 409);      // rule_folder.create 409
    assert.equal((await call('POST', '/rule-folders', { name: '' })).statusCode, 400);               // rule_folder.create 400
    const ops = await folderOf('Ops');
    assert.equal((await call('PUT', `/rule-folders/${acme}`, { name: 'Acme Group' })).statusCode, 200);   // rename
    assert.equal((await call('PUT', `/rule-folders/${ops}`, { name: 'acme group' })).statusCode, 409);    // rename refused
    assert.equal((await call('PUT', '/rule-folders/missing', { name: 'Whatever' })).statusCode, 404);
    await save({ id: 'r1', jiraProjectKey: 'P', jiraIssueType: 'Task', enabled: false });
    await save({ id: 'r2', jiraProjectKey: 'P', jiraIssueType: 'Task', enabled: false });
    const organize = (id: string, folderId: string | null, tags: string[]) => call('PUT', `/integrations/${id}/organization`, { folderId, tags });
    assert.equal((await organize('r1', acme, ['Secret-Tag', 'b'])).statusCode, 200);                // changed: Folder, Rule tags
    assert.equal((await organize('r1', acme, ['b', 'secret-tag'])).statusCode, 200);                  // unchanged
    assert.equal((await organize('r1', acme, ['b'])).statusCode, 200);                                // changed: Rule tags
    assert.equal((await organize('r1', null, ['b'])).statusCode, 200);                                // changed: Folder
    assert.equal((await organize('r1', 'gone', [])).statusCode, 409);                                 // refused
    assert.equal((await organize('nope', null, [])).statusCode, 404);
    assert.equal((await call('PUT', '/integrations/r1/organization', { folderId: null })).statusCode, 400);
    await organize('r2', acme, ['x']);
    assert.equal((await call('DELETE', `/rule-folders/${acme}`)).statusCode, 200);                    // rulesMoved: 1
    assert.equal((await call('DELETE', `/rule-folders/${acme}`)).statusCode, 404);
    // A rule save with an organization names what changed beside the rule's own summary.
    assert.equal((await save({ id: 'r1', jiraProjectKey: 'P', jiraIssueType: 'Task', enabled: false, organization: { folderId: ops, tags: ['b'] } })).statusCode, 200);
    assert.equal((await save({ id: 'r1', jiraProjectKey: 'P', jiraIssueType: 'Task', enabled: false, organization: { folderId: ops, tags: ['b'] } })).statusCode, 200);

    const entries = (await f.all()).reverse();
    const organizeRows = entries.filter(entry => entry.action === 'integration.organize');
    assert.deepEqual(organizeRows.map(entry => [entry.resourceType, entry.resourceId, entry.outcome, entry.summary]), [
      ['integration', 'r1', 200, { changed: ['Folder', 'Rule tags'] }],
      ['integration', 'r1', 200, { unchanged: true }],
      ['integration', 'r1', 200, { changed: ['Rule tags'] }],
      ['integration', 'r1', 200, { changed: ['Folder'] }],
      ['integration', 'r1', 409, null],
      ['integration', 'nope', 404, null],
      ['integration', 'r1', 400, null],
      ['integration', 'r2', 200, { changed: ['Folder', 'Rule tags'] }]
    ]);

    const folderRows = entries.filter(entry => entry.action.startsWith('rule_folder.'));
    assert.deepEqual(folderRows.map(entry => [entry.action, entry.resourceType, entry.resourceId, entry.outcome, entry.summary]), [
      ['rule_folder.create', 'rule_folder', acme, 201, { name: 'Acme Corp' }],
      ['rule_folder.create', 'rule_folder', null, 409, null],
      ['rule_folder.create', 'rule_folder', null, 400, null],
      ['rule_folder.create', 'rule_folder', ops, 201, { name: 'Ops' }],
      ['rule_folder.rename', 'rule_folder', acme, 200, { name: 'Acme Group', previousName: 'Acme Corp' }],
      ['rule_folder.rename', 'rule_folder', ops, 409, null],
      ['rule_folder.rename', 'rule_folder', 'missing', 404, null],
      ['rule_folder.delete', 'rule_folder', acme, 200, { name: 'Acme Group', rulesMoved: 1 }],
      ['rule_folder.delete', 'rule_folder', acme, 404, null]
    ]);

    const saves = entries.filter(entry => entry.action === 'integration.save' && entry.resourceId === 'r1').slice(-2);
    assert.deepEqual(saves.map(entry => entry.summary), [
      { name: 'P ⟷ Freshworks', revision: 1, unchanged: true, organizationChanged: ['Folder'] },
      { name: 'P ⟷ Freshworks', revision: 1, unchanged: true }
    ]);

    // Tag text and request keys are never echoed: a summary holds labels and folder names only.
    const raw = JSON.stringify(entries);
    assert.doesNotMatch(raw, /secret-tag/i);
    assert.doesNotMatch(raw, /"tags"|"folderId"/);
  } finally { await f.close(); }
});

test('a destination write records each secret as the write stored it: a secret its channel drops is cleared, never kept or set', async () => {
  const f = await fixture();
  try {
    const call = async (method: 'POST' | 'PUT', url: string, payload: unknown, expected = 200) => {
      const response = await f.app.inject({ method, url, headers: admin, payload: payload as object });
      assert.equal(response.statusCode, expected, `${method} ${url}: ${response.body}`);
      return response.json();
    };
    const summaryOf = async (action: string, id?: string) =>
      (await f.all()).find(entry => entry.action === action && (id === undefined || entry.resourceId === id))?.summary;
    const generic = { name: 'Hook', enabled: true, channel: 'GENERIC_WEBHOOK', webhookUrl: SECRETS.webhook, signingSecret: SECRETS.signingSecret };

    // Secrets a new destination's channel does not use are ignored, so they are not "set".
    const slack = await call('POST', '/api/notifications', { name: 'Slack', enabled: true, channel: 'SLACK', webhookUrl: SECRETS.webhook, signingSecret: SECRETS.signingSecret, apiKey: SECRETS.opsgenieKey }, 201);
    assert.deepEqual(await summaryOf('notification.create', slack.id), { name: 'Slack', channel: 'SLACK', enabled: true, webhookUrl: 'set' });
    const ops = await call('POST', '/api/notifications', { name: 'Ops', enabled: true, channel: 'OPSGENIE', apiKey: SECRETS.opsgenieKey, webhookUrl: SECRETS.webhook }, 201);
    assert.deepEqual(await summaryOf('notification.create', ops.id), { name: 'Ops', channel: 'OPSGENIE', enabled: true, apiKey: 'set' });

    // A channel change with blank fields: the URL is kept only for the same channel, the signing secret only for a generic webhook.
    const hook = await call('POST', '/api/notifications', generic, 201);
    await call('PUT', `/api/notifications/${hook.id}`, { ...generic, channel: 'SLACK', webhookUrl: '', signingSecret: '' }, 400);
    assert.deepEqual(await summaryOf('notification.update', hook.id), { name: 'Hook', channel: 'SLACK', enabled: true });
    await call('PUT', `/api/notifications/${hook.id}`, { ...generic, channel: 'SLACK', webhookUrl: SECRETS.webhook2, signingSecret: '' });
    assert.deepEqual(await summaryOf('notification.update', hook.id), { name: 'Hook', channel: 'SLACK', enabled: true, webhookUrl: 'replaced', signingSecret: 'cleared' });
    await call('PUT', `/api/notifications/${hook.id}`, { name: 'Hook', enabled: true, channel: 'OPSGENIE', apiKey: SECRETS.opsgenieKey, webhookUrl: '' });
    assert.deepEqual(await summaryOf('notification.update', hook.id), { name: 'Hook', channel: 'OPSGENIE', enabled: true, webhookUrl: 'cleared', apiKey: 'set' });
    await call('PUT', `/api/notifications/${hook.id}`, { name: 'Hook', enabled: true, channel: 'OPSGENIE', apiKey: '' });
    assert.deepEqual(await summaryOf('notification.update', hook.id), { name: 'Hook', channel: 'OPSGENIE', enabled: true, apiKey: 'kept' });
  } finally { await f.close(); }
});

test('the legacy notification setting records the first destination\'s secrets as it stored them', async () => {
  const f = await fixture();
  try {
    const legacy = async (payload: Record<string, unknown>, expected = 200) => {
      const response = await f.app.inject({ method: 'POST', url: '/api/settings/notifications', headers: admin, payload });
      assert.equal(response.statusCode, expected, response.body);
      return (await f.all()).find(entry => entry.action === 'settings.notifications.update')?.summary;
    };
    // Nothing stored and nothing sent: nothing is created, so no secret is reported.
    assert.deepEqual(await legacy({ enabled: false, channel: 'SLACK', webhookUrl: '' }), { channel: 'SLACK', enabled: false });
    assert.deepEqual(await legacy({ enabled: true, channel: 'SLACK', webhookUrl: '' }, 400), { channel: 'SLACK', enabled: true });
    const hook = await f.app.inject({ method: 'POST', url: '/api/notifications', headers: admin,
      payload: { name: 'Hook', enabled: true, channel: 'GENERIC_WEBHOOK', webhookUrl: SECRETS.webhook, signingSecret: SECRETS.signingSecret } });
    assert.equal(hook.statusCode, 201, hook.body);
    // A blank URL keeps the stored one; the legacy body never keeps a signing secret.
    assert.deepEqual(await legacy({ enabled: true, channel: 'GENERIC_WEBHOOK', webhookUrl: '' }),
      { channel: 'GENERIC_WEBHOOK', enabled: true, webhookUrl: 'kept', signingSecret: 'cleared' });
    assert.deepEqual(await legacy({ enabled: true, channel: 'SLACK', webhookUrl: SECRETS.webhook2 }), { channel: 'SLACK', enabled: true, webhookUrl: 'replaced' });
  } finally { await f.close(); }
});
