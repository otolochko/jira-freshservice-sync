import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadSandboxProfile, assertSandboxTargets, acquireSandboxLock } from './live-test-profile.mjs';

const env = {
  MANAGEMENT_API_TOKEN: 'sandbox-secret', SETTINGS_ENCRYPTION_KEY: 'sandbox-key',
  LIVE_TEST_INTEGRATION_ID: 'test-rule', LIVE_TEST_JIRA_URL: 'https://test.atlassian.net',
  LIVE_TEST_FRESH_DOMAIN: 'test.freshservice.com', LIVE_TEST_JIRA_PROJECT_KEY: 'TEST',
};
const jira = { baseUrl: env.LIVE_TEST_JIRA_URL };
const fresh = { domain: env.LIVE_TEST_FRESH_DOMAIN, platform: 'freshservice' };
const rule = { jiraProjectKey: 'TEST', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', syncAttachments: true };

test('sandbox never falls back to the current .env or ambient credentials', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'live-profile-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, '.env'), 'MANAGEMENT_API_TOKEN=production');
  assert.throws(() => loadSandboxProfile(root), /Missing .env.live-test/);
  fs.writeFileSync(path.join(root, '.env.live-test'), 'MANAGEMENT_API_TOKEN=sandbox');
  assert.throws(() => loadSandboxProfile(root), /requires SETTINGS_ENCRYPTION_KEY/);
  fs.writeFileSync(path.join(root, '.env.live-test'), Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n'));
  const profile = loadSandboxProfile(root);
  assert.equal(profile.env.MANAGEMENT_API_TOKEN, 'sandbox-secret');
  assert.equal(profile.baseUrl, 'http://127.0.0.1:3001');
  assert.equal(profile.dbPath, path.join(root, 'data/live-test/sync.db'));
  assert.equal(profile.freshPlatform, 'freshservice');
  assert.deepEqual(profile.mediaGates, { jiraLabel: 'freshservice-integration', freshTag: 'escalate' });
  fs.appendFileSync(path.join(root, '.env.live-test'), '\nLIVE_TEST_MEDIA_JIRA_LABEL=  custom-label  \nLIVE_TEST_MEDIA_FRESH_TAG=  custom tag  \n');
  assert.deepEqual(loadSandboxProfile(root).mediaGates, { jiraLabel: 'custom-label', freshTag: 'custom tag' });
  fs.appendFileSync(path.join(root, '.env.live-test'), '\nLIVE_TEST_FRESH_PLATFORM=freshdesk\n');
  assert.equal(loadSandboxProfile(root).freshPlatform, 'freshdesk');
  fs.appendFileSync(path.join(root, '.env.live-test'), 'LIVE_TEST_FRESH_PLATFORM=other\n');
  assert.throws(() => loadSandboxProfile(root), /Freshworks platform must be/);
});

test('tenant, platform, project and required rule guards reject before provider work', () => {
  const profile = { env, freshPlatform: 'freshservice' };
  assert.doesNotThrow(() => assertSandboxTargets(profile, jira, fresh, rule));
  for (const [j, f, r] of [
    [{ baseUrl: 'https://production.atlassian.net' }, fresh, rule],
    [jira, { ...fresh, domain: 'production.freshservice.com' }, rule],
    [jira, { ...fresh, platform: 'freshdesk' }, rule],
    [jira, fresh, { ...rule, jiraProjectKey: 'PROD' }],
  ]) assert.throws(() => assertSandboxTargets(profile, j, f, r), { code: 'SANDBOX_TARGET_MISMATCH' });
  for (const change of [{ direction: 'JIRA_TO_FRESH' }, { syncAttachments: false }, { workingOnWeekends: false }, { workingHoursFrom: '09:00', workingHoursTo: '18:00' },
    { workingDays: [1, 2, 3, 4, 5] }, { workingDays: [0, 1, 2, 3, 4, 5, 5] }, { holidayDates: ['2026-12-25'] }]) {
    assert.throws(() => assertSandboxTargets(profile, jira, fresh, { ...rule, ...change }), { code: 'SANDBOX_RULE_INVALID' });
  }
  for (const change of [{ workingDays: [0, 1, 2, 3, 4, 5, 6] }, { workingDays: [] }, { holidayDates: [] }, { scheduleTimezone: 'Europe/Kyiv' }]) {
    assert.doesNotThrow(() => assertSandboxTargets(profile, jira, fresh, { ...rule, ...change }));
  }
  const desk = { domain: 'support.freshdesk.com', platform: 'freshdesk' };
  const deskProfile = { env: { ...env, LIVE_TEST_FRESH_DOMAIN: desk.domain }, freshPlatform: 'freshdesk' };
  assert.doesNotThrow(() => assertSandboxTargets(deskProfile, jira, desk, rule));
  assert.throws(() => assertSandboxTargets(deskProfile, jira, { ...desk, platform: 'freshservice' }, rule), { code: 'SANDBOX_TARGET_MISMATCH' });
});

test('sandbox lock excludes concurrent runs and releases for the next run', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'live-lock-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const release = acquireSandboxLock(root);
  assert.throws(() => acquireSandboxLock(root), /locked/);
  release();
  acquireSandboxLock(root)();
});

test('sandbox CLI rejects overrides without connecting to a server', () => {
  for (const args of [['--database', './data/sync.db'], ['--base-url', 'http://127.0.0.1:3000'], ['--integration', 'prod'], ['--manual-only']]) {
    const child = spawnSync(process.execPath, ['scripts/test-live.mjs', '--sandbox', ...args], { encoding: 'utf8' });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /Sandbox disallows/);
  }
});

test('live CLI lists only checks applicable to the requested platform', () => {
  const list = platform => spawnSync(process.execPath, ['scripts/test-live.mjs', '--list', '--platform', platform], { encoding: 'utf8' });
  const desk = list('freshdesk');
  const service = list('freshservice');
  assert.equal(desk.status, 0, desk.stderr);
  assert.equal(service.status, 0, service.stderr);
  assert.match(desk.stdout, /^fresh_attachment_download$/m);
  assert.match(service.stdout, /^fresh_attachment_api_download$/m);
  assert.equal(desk.stdout, service.stdout.replace('fresh_attachment_api_download\n', ''));
  const unknown = list('other');
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Freshworks platform must be/);
  const deskMedia = spawnSync(process.execPath, ['scripts/test-live.mjs', '--sandbox', '--platform', 'freshdesk', '--media', '--list'], { encoding: 'utf8' });
  assert.equal(deskMedia.status, 0, deskMedia.stderr);
  assert.match(deskMedia.stdout, /^fresh_private_inline_to_jira$/m);
  assert.match(deskMedia.stdout, /^fresh_description_inline_on_create$/m);
  assert.doesNotMatch(deskMedia.stdout, /fresh_attachment_api_download/);
});

test('image-next-to-text is a sandbox check and its opt-in steps require it', () => {
  const list = (...args) => spawnSync(process.execPath, ['scripts/test-live.mjs', ...args, '--list'], { encoding: 'utf8' });
  const listed = list('--sandbox', '--image-next-to-text');
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(listed.stdout.trim().split('\n').at(-1), 'fresh_inline_image_next_to_text_resync', 'after the status checks: its resync covers the whole rule');
  assert.doesNotMatch(list('--sandbox').stdout, /next_to_text/);
  for (const args of [['--image-next-to-text'], ['--sandbox', '--resync-whole-rule'], ['--sandbox', '--edit-next-to-image']]) {
    const child = list(...args);
    assert.equal(child.status, 1);
    assert.match(child.stderr, /--image-next-to-text/);
  }
});

test('.env.live-test.example documents the platform, connection and media settings', () => {
  const example = fs.readFileSync('.env.live-test.example', 'utf8');
  assert.match(example, /^LIVE_TEST_FRESH_PLATFORM=freshservice$/m);
  assert.match(example, /LIVE_JIRA_CONNECTION/);
  assert.match(example, /LIVE_FRESH_CONNECTION/);
  assert.match(example, /LIVE_TEST_MEDIA_JIRA_LABEL/);
  assert.match(example, /LIVE_TEST_MEDIA_FRESH_TAG/);
});
