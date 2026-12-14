import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import Fastify from 'fastify';
import { apiRoutes } from '../routes/api.js';
import { AppDatabase } from '../db/database.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import type { AlertService } from '../services/notifications/alertService.js';
import type { SyncEngine } from '../services/sync/syncEngine.js';
import { EXIT, USAGE, runCli } from '../cli/configCli.js';
import { addFreshConnection, addJiraConnection } from './helpers/connections.js';

/**
 * `sync-hub config export|diff|apply` (JFSHD-165) end to end: the CLI talks over real HTTP to the management API on a
 * loopback port, with its environment passed in `io.env` (never process.env).
 */

const TOKEN = 'cli-management-token-7c41e9';
const WRONG_TOKEN = 'cli-wrong-token-0b5d22';
const admin = { authorization: `Bearer ${TOKEN}` };

type Env = Record<string, string | undefined>;
type CliRun = { code: number; stdout: string; stderr: string };

/** Runs the CLI with this environment and captures its output; no output may ever carry a token. */
async function runWith(argv: string[], env: Env): Promise<CliRun> {
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, { env, stdout: text => { stdout += text; }, stderr: text => { stderr += text; } });
  for (const secret of [TOKEN, WRONG_TOKEN]) {
    assert.ok(!stdout.includes(secret), `stdout of ${argv.join(' ')} contains a token`);
    assert.ok(!stderr.includes(secret), `stderr of ${argv.join(' ')} contains a token`);
  }
  return { code, stdout, stderr };
}

/** A port nothing listens on (bound, then released). */
async function freePort(): Promise<number> {
  const probe = net.createServer();
  await once(probe.listen(0, '127.0.0.1'), 'listening');
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  return port;
}

async function fixture() {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const app = Fastify();
  const db = new AppDatabase(':memory:');
  await app.register(apiRoutes, {
    prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService: {} as AlertService, syncEngine: {} as SyncEngine
  });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sync-hub-cli-'));
  return {
    app, db, url, dir,
    file: (name: string) => path.join(dir, name),
    /** The CLI against this server with the right token; `env` overrides either variable. */
    run: (argv: string[], env: Env = {}) => runWith(argv, { SYNC_HUB_URL: url, MANAGEMENT_API_TOKEN: TOKEN, ...env }),
    async close() {
      await app.close();
      db.close();
      await fs.rm(dir, { recursive: true, force: true });
      for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
        if (value === undefined) delete process.env[name!];
        else process.env[name!] = value;
      }
    }
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/**
 * Two connections and two rules saved through POST /api/integrations: `service-desk` (enabled, on both connections)
 * and `ops-tasks` (disabled, unassigned).
 */
async function seed(f: Fixture) {
  const jiraId = addJiraConnection(f.db, { name: 'Jira Prod' });
  const freshId = addFreshConnection(f.db, { name: 'Freshservice Prod' });
  for (const payload of [
    { name: 'Service Desk', slug: 'service-desk', jiraProjectKey: 'SD', jiraIssueType: 'Bug', enabled: true, jiraConnectionId: jiraId, freshConnectionId: freshId },
    { name: 'Ops tasks', slug: 'ops-tasks', jiraProjectKey: 'OPS', jiraIssueType: 'Task', enabled: false }
  ]) {
    const res = await f.app.inject({ method: 'POST', url: '/api/integrations', headers: admin, payload });
    assert.equal(res.statusCode, 200, res.body);
  }
  // Rules are exported newest first by created_at, which has whole seconds: pin it so the order never depends on
  // whether the two saves fell in the same second.
  const pin = (f.db as any).db.prepare('UPDATE integrations SET created_at = ? WHERE slug = ?');
  pin.run('2030-01-02 00:00:00', 'service-desk');
  pin.run('2030-01-01 00:00:00', 'ops-tasks');
  return { jiraId, freshId };
}

const bySlug = (f: Fixture, slug: string) => f.db.getAllIntegrations().find(rule => rule.slug === slug);
const envelope = (integrations: unknown[]) => ({ format: 'jira-fresh-sync-hub/integrations', version: 1, integrations });
const writeJson = (file: string, value: unknown) => fs.writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
const applyAudits = (f: Fixture) => f.db.searchAdminAudit({ limit: 100 }).entries.filter(entry => entry.action.includes('apply'));

test('config export writes a deterministic file with slugs and connection names, and reports on stderr', async () => {
  const f = await fixture();
  try {
    await seed(f);
    const file = f.file('rules.json');
    const res = await f.run(['config', 'export', file]);
    assert.equal(res.code, EXIT.OK, res.stderr);
    assert.equal(res.stdout, '');
    assert.equal(res.stderr, `Exported 2 integration rules to ${file}\n`);

    const text = await fs.readFile(file, 'utf8');
    const parsed = JSON.parse(text);
    // 2-space JSON with a trailing newline, and no exportedAt: the same rules always give the same file.
    assert.equal(text, `${JSON.stringify(parsed, null, 2)}\n`);
    assert.deepEqual(Object.keys(parsed), ['format', 'version', 'integrations']);
    assert.equal(parsed.format, 'jira-fresh-sync-hub/integrations');
    assert.equal(parsed.version, 1);
    assert.equal(parsed.integrations.length, 2);
    const serviceDesk = parsed.integrations.find((rule: any) => rule.slug === 'service-desk');
    assert.equal(serviceDesk.name, 'Service Desk');
    assert.equal(serviceDesk.jiraConnectionName, 'Jira Prod');
    assert.equal(serviceDesk.freshConnectionName, 'Freshservice Prod');
    const ops = parsed.integrations.find((rule: any) => rule.slug === 'ops-tasks');
    assert.ok(ops, 'the unassigned rule is exported with its slug');
    assert.ok(!('jiraConnectionName' in ops) && !('freshConnectionName' in ops), 'an unassigned rule names no connection');
    for (const rule of parsed.integrations) {
      for (const key of ['id', 'createdAt', 'updatedAt', 'jiraConnectionId', 'freshConnectionId']) assert.ok(!(key in rule), key);
    }

    // A second export of the same rules is byte for byte the same.
    const again = await f.run(['config', 'export', file]);
    assert.equal(again.code, EXIT.OK);
    assert.equal(await fs.readFile(file, 'utf8'), text);
  } finally { await f.close(); }
});

test('config export writes to stdout without a file or with "-"', async () => {
  const f = await fixture();
  try {
    await seed(f);
    const file = f.file('rules.json');
    assert.equal((await f.run(['config', 'export', file])).code, EXIT.OK);
    const expected = await fs.readFile(file, 'utf8');
    for (const argv of [['config', 'export'], ['config', 'export', '-']]) {
      const res = await f.run(argv);
      assert.equal(res.code, EXIT.OK, argv.join(' '));
      assert.equal(res.stderr, '', argv.join(' '));
      assert.equal(res.stdout, expected, argv.join(' '));
    }
    assert.deepEqual((await fs.readdir(f.dir)).sort(), ['rules.json'], 'no file named "-" is written');
  } finally { await f.close(); }
});

test('export, edit, diff, apply and diff again: the plan, the saved rules, the APPLY revisions and the audit entry', async () => {
  const f = await fixture();
  try {
    const { jiraId, freshId } = await seed(f);
    const serviceDeskId = bySlug(f, 'service-desk')!.id;
    const file = f.file('rules.json');
    assert.equal((await f.run(['config', 'export', file])).code, EXIT.OK);

    // The unedited export round-trips: nothing to change.
    const untouched = await f.run(['config', 'diff', file]);
    assert.equal(untouched.code, EXIT.OK, untouched.stdout + untouched.stderr);
    assert.equal(untouched.stderr, '');
    assert.equal(untouched.stdout, [
      '= unchanged service-desk  "Service Desk"',
      '= unchanged ops-tasks  "Ops tasks"',
      'Plan: 0 to create, 0 to update, 2 unchanged.',
      ''
    ].join('\n'));

    const exported = JSON.parse(await fs.readFile(file, 'utf8'));
    const serviceDesk = exported.integrations.find((rule: any) => rule.slug === 'service-desk');
    serviceDesk.pollingIntervalSeconds = 300;
    // One status mapping replaced: one added, one removed.
    serviceDesk.statusMappings = [...serviceDesk.statusMappings.filter((mapping: any) => mapping.jiraStatus !== 'Done'), { jiraStatus: 'Closed', freshStatus: 5 }];
    // The instance keeps on/off state: the file's enabled is ignored.
    serviceDesk.enabled = false;
    exported.integrations.push({
      name: 'New rule', slug: 'new-rule', jiraProjectKey: 'NEW', jiraIssueType: 'Task', enabled: true,
      jiraConnectionName: 'Jira Prod', freshConnectionName: 'Freshservice Prod'
    });
    await writeJson(file, exported);

    const diff = await f.run(['config', 'diff', file]);
    assert.equal(diff.code, EXIT.CHANGES, diff.stdout + diff.stderr);
    assert.equal(diff.stderr, '');
    assert.equal(diff.stdout, [
      '~ update    service-desk  "Service Desk"',
      '    Polling interval: 120 → 300',
      '    Status mappings: 1 added, 1 removed',
      '= unchanged ops-tasks  "Ops tasks"',
      '+ create    new-rule  "New rule"',
      'Plan: 1 to create, 1 to update, 1 unchanged.',
      ''
    ].join('\n'));
    // The dry run saved nothing and is never audited.
    assert.equal(f.db.getAllIntegrations().length, 2);
    assert.equal(bySlug(f, 'service-desk')!.pollingIntervalSeconds, 120);
    assert.equal(f.db.currentRuleVersion(serviceDeskId), 1);
    assert.deepEqual(applyAudits(f), []);

    const apply = await f.run(['config', 'apply', file]);
    assert.equal(apply.code, EXIT.OK, apply.stdout + apply.stderr);
    assert.equal(apply.stderr, '');
    assert.equal(apply.stdout, [
      '~ update    service-desk  "Service Desk" (v2)',
      '    Polling interval: 120 → 300',
      '    Status mappings: 1 added, 1 removed',
      '= unchanged ops-tasks  "Ops tasks"',
      '+ create    new-rule  "New rule" (v1)',
      'Applied: 1 created, 1 updated, 1 unchanged.',
      ''
    ].join('\n'));

    const updated = bySlug(f, 'service-desk')!;
    assert.equal(updated.id, serviceDeskId);
    assert.equal(updated.pollingIntervalSeconds, 300);
    assert.equal(updated.enabled, true, 'apply never changes on/off state');
    assert.deepEqual(updated.statusMappings.map(mapping => mapping.jiraStatus), ['To Do', 'In Progress', 'Closed']);
    const created = bySlug(f, 'new-rule')!;
    assert.ok(created, 'the new rule is created');
    assert.equal(created.enabled, false, 'a new rule starts disabled');
    assert.equal(created.jiraConnectionId, jiraId);
    assert.equal(created.freshConnectionId, freshId);
    assert.equal(f.db.getAllIntegrations().length, 3);

    // The bearer token reached the server: the revisions and the audit entry name the management token.
    const [updateRevision] = f.db.listIntegrationRevisions(serviceDeskId, { limit: 1 });
    assert.equal(updateRevision.version, 2);
    assert.equal(updateRevision.kind, 'APPLY');
    assert.equal(updateRevision.actor, 'management-token');
    assert.equal(updateRevision.summary, 'Applied: Polling interval, Status mappings');
    const [createRevision] = f.db.listIntegrationRevisions(created.id, { limit: 1 });
    assert.equal(createRevision.version, 1);
    assert.equal(createRevision.kind, 'APPLY');
    assert.equal(createRevision.actor, 'management-token');
    assert.equal(createRevision.summary, 'Applied');
    assert.equal(f.db.currentRuleVersion(bySlug(f, 'ops-tasks')!.id), 1, 'an unchanged rule records no revision');

    const audits = applyAudits(f);
    assert.equal(audits.length, 1, 'only the apply is audited, never its dry runs');
    const [audit] = audits;
    assert.equal(audit.action, 'integration.apply');
    assert.equal(audit.resourceType, 'integration');
    assert.equal(audit.actor, 'management-token');
    assert.equal(audit.authMode, 'bearer');
    assert.equal(audit.outcome, 200);
    assert.equal(audit.summary?.count, 3);
    assert.deepEqual([...(audit.summary?.integrationIds as string[])].sort(), [serviceDeskId, created.id].sort());
    assert.ok(!JSON.stringify(audit).includes(TOKEN));

    const after = await f.run(['config', 'diff', file]);
    assert.equal(after.code, EXIT.OK, after.stdout + after.stderr);
    assert.equal(after.stderr, '');
    assert.equal(after.stdout, [
      '= unchanged service-desk  "Service Desk"',
      '= unchanged ops-tasks  "Ops tasks"',
      '= unchanged new-rule  "New rule"',
      'Plan: 0 to create, 0 to update, 3 unchanged.',
      ''
    ].join('\n'));

    // Applying the same file again changes nothing and records no revision.
    const reapply = await f.run(['config', 'apply', file]);
    assert.equal(reapply.code, EXIT.OK, reapply.stdout + reapply.stderr);
    assert.match(reapply.stdout, /Applied: 0 created, 0 updated, 3 unchanged\.\n$/);
    assert.ok(!reapply.stdout.includes('(v'), 'an unchanged rule shows no version');
    assert.equal(f.db.currentRuleVersion(serviceDeskId), 2);
  } finally { await f.close(); }
});

test('a refused apply prints the plan with the reason, exits 1 and saves nothing', async () => {
  const f = await fixture();
  try {
    await seed(f);
    const serviceDeskId = bySlug(f, 'service-desk')!.id;
    const file = f.file('refused.json');
    await writeJson(file, envelope([
      { name: 'Service Desk', slug: 'service-desk', jiraProjectKey: 'SD', jiraIssueType: 'Bug', pollingIntervalSeconds: 600,
        jiraConnectionName: 'Jira Prod', freshConnectionName: 'Freshservice Prod' },
      { name: 'New rule', slug: 'new-rule', jiraProjectKey: 'NEW', jiraIssueType: 'Task', jiraConnectionName: 'Missing Jira' }
    ]));
    const expectedStdout = [
      '~ update    service-desk  "Service Desk"',
      '    Polling interval: 120 → 600',
      '! refused   new-rule  "New rule"',
      '    No Jira connection is named "Missing Jira"',
      ''
    ].join('\n');
    const expectedStderr = 'Error: 1 of 2 integration rules cannot be applied; nothing was saved\n';

    // The dry run answers the same refusal: exit 1, not 2.
    const diff = await f.run(['config', 'diff', file]);
    assert.equal(diff.code, EXIT.ERROR);
    assert.equal(diff.stdout, expectedStdout);
    assert.equal(diff.stderr, expectedStderr);

    const apply = await f.run(['config', 'apply', file]);
    assert.equal(apply.code, EXIT.ERROR);
    assert.equal(apply.stdout, expectedStdout);
    assert.equal(apply.stderr, expectedStderr);

    assert.equal(f.db.getAllIntegrations().length, 2);
    assert.equal(bySlug(f, 'new-rule'), undefined);
    assert.equal(bySlug(f, 'service-desk')!.pollingIntervalSeconds, 120, 'the valid rule of the file is not saved either');
    assert.equal(f.db.currentRuleVersion(serviceDeskId), 1);
    const audits = applyAudits(f);
    assert.equal(audits.length, 1);
    assert.equal(audits[0].outcome, 409);
    assert.equal(audits[0].actor, 'management-token');
    assert.deepEqual(audits[0].summary?.refused, ['new-rule']);
  } finally { await f.close(); }
});

test('a file the server rejects with 400 prints "<Command> failed: HTTP 400: <error>" and exits 1', async () => {
  const f = await fixture();
  try {
    await seed(f);
    const noSlug = f.file('no-slug.json');
    await writeJson(noSlug, envelope([{ name: 'No slug', jiraProjectKey: 'NS', jiraIssueType: 'Task' }]));
    const missingSlug = 'Integration #1 (index 0) is invalid at slug: slug is required: apply finds the rule to create or update by its slug';
    const apply = await f.run(['config', 'apply', noSlug]);
    assert.equal(apply.code, EXIT.ERROR);
    assert.equal(apply.stdout, '');
    assert.equal(apply.stderr, `Apply failed: HTTP 400: ${missingSlug}\n`);
    const diff = await f.run(['config', 'diff', noSlug]);
    assert.equal(diff.code, EXIT.ERROR);
    assert.equal(diff.stdout, '');
    assert.equal(diff.stderr, `Diff failed: HTTP 400: ${missingSlug}\n`);

    const duplicate = f.file('duplicate.json');
    const item = { name: 'Twice', slug: 'twice', jiraProjectKey: 'TW', jiraIssueType: 'Task' };
    await writeJson(duplicate, envelope([item, { ...item, name: 'Twice again' }]));
    const duplicateRun = await f.run(['config', 'apply', duplicate]);
    assert.equal(duplicateRun.code, EXIT.ERROR);
    assert.equal(duplicateRun.stderr, 'Apply failed: HTTP 400: Integrations #1 and #2 have the same slug "twice"\n');

    assert.equal(f.db.getAllIntegrations().length, 2);
  } finally { await f.close(); }
});

test('a wrong or missing token exits 1 with HTTP 401 and never prints the token', async () => {
  const f = await fixture();
  try {
    await seed(f);
    const file = f.file('rules.json');
    for (const env of [{ MANAGEMENT_API_TOKEN: WRONG_TOKEN }, { MANAGEMENT_API_TOKEN: undefined }, { MANAGEMENT_API_TOKEN: '   ' }]) {
      const res = await f.run(['config', 'export', file], env);
      assert.equal(res.code, EXIT.ERROR, JSON.stringify(env));
      assert.equal(res.stdout, '');
      assert.equal(res.stderr, 'Export failed: HTTP 401: Management API authentication required\n');
    }
    await fs.access(file).then(() => assert.fail('no export file is written on a refused export'), () => undefined);

    await writeJson(file, envelope([{ name: 'X', slug: 'x', jiraProjectKey: 'X', jiraIssueType: 'Task' }]));
    const apply = await f.run(['config', 'apply', file], { MANAGEMENT_API_TOKEN: WRONG_TOKEN });
    assert.equal(apply.code, EXIT.ERROR);
    assert.match(apply.stderr, /^Apply failed: HTTP 401/);
    assert.equal(f.db.getAllIntegrations().length, 2);
  } finally { await f.close(); }
});

test('--url and --url= override SYNC_HUB_URL; an unreachable server exits 1 with "Cannot reach Sync Hub"', async () => {
  const f = await fixture();
  try {
    await seed(f);
    const dead = `http://127.0.0.1:${await freePort()}`;
    const expected = (await f.run(['config', 'export'])).stdout;
    assert.ok(expected.includes('"service-desk"'));

    const unreachable = await f.run(['config', 'export'], { SYNC_HUB_URL: dead });
    assert.equal(unreachable.code, EXIT.ERROR);
    assert.equal(unreachable.stdout, '');
    assert.equal(unreachable.stderr, 'Cannot reach Sync Hub: ECONNREFUSED\n');

    for (const argv of [
      ['config', 'export', '--url', f.url],
      ['config', 'export', `--url=${f.url}`],
      ['--url', `${f.url}/`, 'config', 'export']
    ]) {
      const res = await f.run(argv, { SYNC_HUB_URL: dead });
      assert.equal(res.code, EXIT.OK, `${argv.join(' ')}: ${res.stderr}`);
      assert.equal(res.stdout, expected, argv.join(' '));
      assert.equal(res.stderr, '', argv.join(' '));
    }

    // --url wins over a working SYNC_HUB_URL too.
    const overridden = await f.run(['config', 'export', `--url=${dead}`]);
    assert.equal(overridden.code, EXIT.ERROR);
    assert.equal(overridden.stderr, 'Cannot reach Sync Hub: ECONNREFUSED\n');

    const file = f.file('rules.json');
    await fs.writeFile(file, expected);
    const diff = await f.run(['config', 'diff', file, '--url', dead]);
    assert.equal(diff.code, EXIT.ERROR);
    assert.equal(diff.stderr, 'Cannot reach Sync Hub: ECONNREFUSED\n');
  } finally { await f.close(); }
});

test('a redirect is not followed, so the token never reaches another host', async () => {
  const seen: Array<string | undefined> = [];
  const target = http.createServer((req, res) => { seen.push(req.headers.authorization); res.end('{}'); });
  await once(target.listen(0, '127.0.0.1'), 'listening');
  const targetUrl = `http://127.0.0.1:${(target.address() as net.AddressInfo).port}`;
  const redirector = http.createServer((req, res) => { res.writeHead(302, { location: `${targetUrl}${req.url}` }); res.end(); });
  await once(redirector.listen(0, '127.0.0.1'), 'listening');
  const redirectorUrl = `http://127.0.0.1:${(redirector.address() as net.AddressInfo).port}`;
  try {
    const res = await runWith(['config', 'export'], { SYNC_HUB_URL: redirectorUrl, MANAGEMENT_API_TOKEN: TOKEN });
    assert.equal(res.code, EXIT.ERROR);
    assert.equal(res.stdout, '');
    assert.equal(res.stderr, 'Export failed: HTTP 302\n');
    assert.deepEqual(seen, []);
  } finally {
    await new Promise<void>(resolve => target.close(() => resolve()));
    await new Promise<void>(resolve => redirector.close(() => resolve()));
  }
});

test('a missing file, a file that is not JSON and JSON that is not an object exit 1 with the message', async () => {
  const f = await fixture();
  try {
    await seed(f);
    const missing = f.file('missing.json');
    for (const command of ['diff', 'apply']) {
      const res = await f.run(['config', command, missing]);
      assert.equal(res.code, EXIT.ERROR, command);
      assert.equal(res.stdout, '', command);
      assert.equal(res.stderr, `Cannot read ${missing}: ENOENT\n`, command);
    }

    const invalid = f.file('invalid.json');
    await fs.writeFile(invalid, '{ "format": ');
    for (const command of ['diff', 'apply']) {
      const res = await f.run(['config', command, invalid]);
      assert.equal(res.code, EXIT.ERROR, command);
      assert.equal(res.stdout, '', command);
      assert.ok(res.stderr.startsWith(`${invalid} is not valid JSON: `), res.stderr);
      assert.ok(!res.stderr.includes(USAGE), 'a bad file is not an argument mistake');
    }

    // Valid JSON that is not an object never leaves the CLI: Axios refuses a number or `true` before sending it (which
    // read as "Cannot reach Sync Hub") and sends a string, `false` or `null` as a form (HTTP 415, an audited apply).
    const notObject = f.file('not-object.json');
    for (const text of ['123', 'true', 'false', 'null', '"rules"', '[]']) {
      await fs.writeFile(notObject, text);
      for (const command of ['diff', 'apply']) {
        const res = await f.run(['config', command, notObject]);
        assert.equal(res.code, EXIT.ERROR, `${command} ${text}`);
        assert.equal(res.stdout, '', `${command} ${text}`);
        assert.equal(res.stderr, `${notObject} is not an integration export: it must contain a JSON object\n`, `${command} ${text}`);
      }
    }
    assert.equal(f.db.getAllIntegrations().length, 2);
    assert.deepEqual(applyAudits(f), []);
  } finally { await f.close(); }
});

test('argument mistakes exit 1 with the message and the usage on stderr; --help prints the usage on stdout', async () => {
  const f = await fixture();
  try {
    await seed(f);
    const cases: Array<[string[], string]> = [
      [[], 'Missing command'],
      [['sync'], 'Unknown command sync'],
      [['config'], 'Missing config command'],
      [['config', 'push'], 'Unknown config command push'],
      [['config', 'diff'], 'config diff needs a file'],
      [['config', 'apply'], 'config apply needs a file'],
      [['config', 'apply', '-'], 'config apply needs a file'],
      [['config', 'export', '--verbose'], 'Unknown option --verbose'],
      [['config', 'export', '-x'], 'Unknown option -x'],
      [['config', 'export', 'a.json', 'b.json'], 'Unexpected argument b.json'],
      [['config', 'export', '--url'], '--url needs a value']
    ];
    for (const [argv, message] of cases) {
      const res = await f.run(argv);
      assert.equal(res.code, EXIT.ERROR, argv.join(' '));
      assert.equal(res.stdout, '', argv.join(' '));
      assert.equal(res.stderr, `${message}\n\n${USAGE}`, argv.join(' '));
    }
    assert.deepEqual(await fs.readdir(f.dir), [], 'no argument mistake writes a file');

    for (const argv of [['--help'], ['-h'], ['config', 'apply', 'rules.json', '--help']]) {
      const res = await f.run(argv);
      assert.equal(res.code, EXIT.OK, argv.join(' '));
      assert.equal(res.stdout, USAGE, argv.join(' '));
      assert.equal(res.stderr, '', argv.join(' '));
    }
    assert.equal(f.db.getAllIntegrations().length, 2);
  } finally { await f.close(); }
});

test('a Sync Hub URL with credentials or a scheme other than http(s) exits 1 before any request', async () => {
  const f = await fixture();
  try {
    await seed(f);
    const port = new URL(f.url).port;
    const withCredentials = await f.run(['config', 'export', '--url', `http://admin:url-secret-pw@127.0.0.1:${port}`]);
    assert.equal(withCredentials.code, EXIT.ERROR);
    assert.equal(withCredentials.stdout, '');
    assert.equal(withCredentials.stderr, 'The Sync Hub URL must not contain credentials; set MANAGEMENT_API_TOKEN instead\n');
    assert.ok(!withCredentials.stderr.includes('url-secret-pw'));

    const envCredentials = await f.run(['config', 'export'], { SYNC_HUB_URL: `http://${TOKEN}@127.0.0.1:${port}` });
    assert.equal(envCredentials.code, EXIT.ERROR);
    assert.equal(envCredentials.stderr, 'The Sync Hub URL must not contain credentials; set MANAGEMENT_API_TOKEN instead\n');

    const ftp = await f.run(['config', 'export', '--url=ftp://127.0.0.1/']);
    assert.equal(ftp.code, EXIT.ERROR);
    assert.equal(ftp.stdout, '');
    assert.equal(ftp.stderr, 'Invalid Sync Hub URL: use http:// or https://\n');

    const garbage = await f.run(['config', 'export'], { SYNC_HUB_URL: 'not a url' });
    assert.equal(garbage.code, EXIT.ERROR);
    assert.equal(garbage.stderr, 'Invalid Sync Hub URL: use http(s)://host[:port]\n');

    // A refused URL is never echoed, so credentials in one that is malformed or not http(s) stay out of CI logs too.
    for (const [url, message] of [
      [`ftp://admin:${TOKEN}@127.0.0.1/`, 'The Sync Hub URL must not contain credentials; set MANAGEMENT_API_TOKEN instead'],
      [`http://admin:${TOKEN}@127.0.0.1:99999/`, 'Invalid Sync Hub URL: use http(s)://host[:port]'],
      [`admin:${TOKEN}@sync.example.com`, 'Invalid Sync Hub URL: use http:// or https://']
    ]) {
      const res = await f.run(['config', 'export'], { SYNC_HUB_URL: url });
      assert.equal(res.code, EXIT.ERROR, url);
      assert.equal(res.stderr, `${message}\n`, url);
    }
  } finally { await f.close(); }
});

test('a Sync Hub URL with a query or fragment (an address copied from the dashboard) exits 1 before any request; a path prefix and an empty ? or # work', async () => {
  // Axios would append /api/... after the ? or #, and the request would go to / (the fragment is never sent).
  const paths: string[] = [];
  const server = http.createServer((req, res) => { paths.push(req.url!); res.writeHead(404); res.end(); });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  try {
    for (const url of [`${base}/#integrations`, `${base}/#logs?view=admin`, `${base}/?tab=rules`, `${base}?a=1#b`]) {
      const res = await runWith(['config', 'export'], { SYNC_HUB_URL: url, MANAGEMENT_API_TOKEN: TOKEN });
      assert.equal(res.code, EXIT.ERROR, url);
      assert.equal(res.stdout, '', url);
      assert.equal(res.stderr, 'Invalid Sync Hub URL: remove the ?query and #fragment\n', url);
    }
    assert.deepEqual(paths, []);

    // The path stays part of the base URL: a Sync Hub behind a proxy at /sync-hub/ gets /sync-hub/api/...
    for (const url of [`${base}/sync-hub/`, `${base}/sync-hub`, `${base}/sync-hub/#`]) {
      const res = await runWith(['config', 'export'], { SYNC_HUB_URL: url, MANAGEMENT_API_TOKEN: TOKEN });
      assert.equal(res.stderr, 'Export failed: HTTP 404\n', url);
    }
    assert.deepEqual(paths, Array(3).fill('/sync-hub/api/integrations/export'));
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }

  // An empty ? or # carries nothing, so the address works.
  const f = await fixture();
  try {
    await seed(f);
    for (const url of [`${f.url}/#`, `${f.url}/?`, `${f.url}?#`]) {
      const res = await f.run(['config', 'export'], { SYNC_HUB_URL: url });
      assert.equal(res.code, EXIT.OK, `${url} ${res.stderr}`);
      assert.equal(JSON.parse(res.stdout).integrations.length, 2, url);
    }
  } finally { await f.close(); }
});

test('a 200 that is not an export or an apply result (a sign-in or proxy page) exits 1 and writes nothing', async () => {
  const page = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>Sign in</html>'); });
  await once(page.listen(0, '127.0.0.1'), 'listening');
  const pageUrl = `http://127.0.0.1:${(page.address() as net.AddressInfo).port}`;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sync-hub-cli-'));
  try {
    const file = path.join(dir, 'rules.json');
    await fs.writeFile(file, 'ORIGINAL');
    for (const argv of [['config', 'export'], ['config', 'export', file]]) {
      const res = await runWith(argv, { SYNC_HUB_URL: pageUrl, MANAGEMENT_API_TOKEN: TOKEN });
      assert.equal(res.code, EXIT.ERROR, argv.join(' '));
      assert.equal(res.stdout, '', argv.join(' '));
      assert.equal(res.stderr, 'Export failed: the response is not an integration export; check the Sync Hub URL\n', argv.join(' '));
    }
    assert.equal(await fs.readFile(file, 'utf8'), 'ORIGINAL');

    const plan = path.join(dir, 'plan.json');
    await fs.writeFile(plan, JSON.stringify({ format: 'jira-fresh-sync-hub/integrations', version: 1, integrations: [] }));
    for (const [command, label] of [['diff', 'Diff'], ['apply', 'Apply']]) {
      const res = await runWith(['config', command, plan], { SYNC_HUB_URL: pageUrl, MANAGEMENT_API_TOKEN: TOKEN });
      assert.equal(res.code, EXIT.ERROR, command);
      assert.equal(res.stdout, '', command);
      assert.equal(res.stderr, `${label} failed: the response is not an apply result; check the Sync Hub URL\n`, command);
    }
  } finally {
    await new Promise<void>(resolve => page.close(() => resolve()));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a list whose items only change order is shown as reordered, never as 0 added, 0 removed', async () => {
  const f = await fixture();
  try {
    await seed(f);
    const file = f.file('rules.json');
    assert.equal((await f.run(['config', 'export', file])).code, EXIT.OK);
    const exported = JSON.parse(await fs.readFile(file, 'utf8'));
    const serviceDesk = exported.integrations.find((rule: any) => rule.slug === 'service-desk');
    assert.ok(serviceDesk.statusMappings.length > 1);
    serviceDesk.statusMappings = [...serviceDesk.statusMappings].reverse();
    await writeJson(file, exported);
    const diff = await f.run(['config', 'diff', file]);
    assert.equal(diff.code, EXIT.CHANGES, diff.stdout + diff.stderr);
    assert.match(diff.stdout, /^ {4}Status mappings: reordered$/m);
    assert.doesNotMatch(diff.stdout, /0 added, 0 removed/);
  } finally { await f.close(); }
});
