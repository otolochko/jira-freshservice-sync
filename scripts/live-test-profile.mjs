import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';

export function validateFreshPlatform(platform) {
  if (platform !== 'freshdesk' && platform !== 'freshservice') {
    throw new Error('Freshworks platform must be freshdesk or freshservice');
  }
  return platform;
}

/** Read only the sandbox file: ambient variables and the default .env are never merged. */
export function loadSandboxProfile(root) {
  const filename = path.join(root, '.env.live-test');
  if (!fs.existsSync(filename)) throw new Error('Missing .env.live-test; configure it using .env.live-test.example');
  const env = dotenv.parse(fs.readFileSync(filename));
  for (const key of ['MANAGEMENT_API_TOKEN', 'SETTINGS_ENCRYPTION_KEY', 'LIVE_TEST_INTEGRATION_ID', 'LIVE_TEST_JIRA_URL', 'LIVE_TEST_FRESH_DOMAIN', 'LIVE_TEST_JIRA_PROJECT_KEY']) {
    if (!env[key]?.trim()) throw new Error(`Sandbox profile requires ${key}`);
  }
  return {
    env,
    baseUrl: 'http://127.0.0.1:3001',
    dbPath: path.join(root, 'data/live-test/sync.db'),
    integrationId: env.LIVE_TEST_INTEGRATION_ID.trim(),
    freshPlatform: validateFreshPlatform(env.LIVE_TEST_FRESH_PLATFORM?.trim() || 'freshservice'),
    mediaGates: {
      jiraLabel: env.LIVE_TEST_MEDIA_JIRA_LABEL?.trim() || 'freshservice-integration',
      freshTag: env.LIVE_TEST_MEDIA_FRESH_TAG?.trim() || 'escalate',
    },
  };
}

const normalized = value => String(value || '').trim().replace(/\/+$/, '').toLowerCase();

/** Check both the stored credentials and the selected server rule before provider writes. */
export function assertSandboxTargets(profile, jira, fresh, rule) {
  if (normalized(jira.baseUrl) !== normalized(profile.env.LIVE_TEST_JIRA_URL) ||
      normalized(fresh.domain) !== normalized(profile.env.LIVE_TEST_FRESH_DOMAIN) ||
      fresh.platform !== profile.freshPlatform || rule.jiraProjectKey !== profile.env.LIVE_TEST_JIRA_PROJECT_KEY.trim()) {
    throw Object.assign(new Error('Sandbox provider or project mismatch; no test records were created'), { code: 'SANDBOX_TARGET_MISMATCH' });
  }
  if (rule.direction !== 'BIDIRECTIONAL' || rule.conflictResolution !== 'LAST_WINS' || !rule.syncAttachments ||
      rule.workingOnWeekends === false || (rule.workingHoursFrom && rule.workingHoursTo && rule.workingHoursFrom !== rule.workingHoursTo) ||
      (Array.isArray(rule.workingDays) && rule.workingDays.length > 0 && new Set(rule.workingDays).size < 7) ||
      (Array.isArray(rule.holidayDates) && rule.holidayDates.length > 0)) {
    throw Object.assign(new Error('Sandbox requires two-way LAST_WINS, attachments and unrestricted schedule'), { code: 'SANDBOX_RULE_INVALID' });
  }
}

/** Exclusive local lock; after a hard kill an operator must verify and remove the stale lock. */
export function acquireSandboxLock(root) {
  const directory = path.join(root, '.artifacts/live-tests');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const filename = path.join(directory, 'sandbox.lock');
  let fd;
  try { fd = fs.openSync(filename, 'wx', 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('Sandbox run is locked; see .artifacts/live-tests/sandbox.lock', { cause: error });
    throw error;
  }
  fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  fs.closeSync(fd);
  return () => fs.unlinkSync(filename);
}
