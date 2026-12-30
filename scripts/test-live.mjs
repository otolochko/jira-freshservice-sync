#!/usr/bin/env node
/** Opt-in live test using the running server, its existing database and its selected rule. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { conditionCheck, conditionScenario, customFieldChecks, customFieldQuiet, customFieldScenarios, customFieldTypes, fieldScenario, runConditionScenario, runFieldScenario, UnsupportedFieldCheck } from './live-field-checks.mjs';
import { CommentCheckError, runCommentScenario, verifyCommentAuthors } from './live-comment-checks.mjs';
import { deleteScenarioLinks, imageNextToTextCheck, imageNextToTextScenario, mediaChecks, mediaScenarioRunner, mediaStagingAllowed, pairJobs } from './live-media-checks.mjs';
import { loadSandboxProfile, assertSandboxTargets, acquireSandboxLock, validateFreshPlatform } from './live-test-profile.mjs';
import { listConnections, selectConnection, loadConnection, selectSandboxCommentAuthors } from './live-connections.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(root, 'package.json'));
const checks = ['fixture_and_link', 'automatic_polling', 'jira_title_update', 'replay_no_duplicate', 'fresh_title_update', 'jira_attachment_to_fresh', 'jira_attachment_download', 'fresh_attachment_download', 'fresh_attachment_api_download', 'fresh_inline_metadata_download', 'bot_comments_and_private_notes', 'jira_priority_to_fresh', 'fresh_priority_to_jira', 'jira_status_to_fresh', 'fresh_status_to_jira'];
const checksForPlatform = platform => checks.filter(name => platform !== 'freshdesk' || name !== 'fresh_attachment_api_download');
const args = process.argv.slice(2);
let integrationId, baseUrl, dbPath, jiraConnectionArg, freshConnectionArg, expectedPlatform, timeoutSeconds = 600, keep = false, list = false, manualOnly = false, sandbox = false, media = false;
let imageNextToText = false, resyncWholeRule = false, editNextToImage = false;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--keep') keep = true;
  else if (arg === '--media') media = true;
  else if (arg === '--image-next-to-text') imageNextToText = true;
  else if (arg === '--resync-whole-rule') resyncWholeRule = true;
  else if (arg === '--edit-next-to-image') editNextToImage = true;
  else if (arg === '--sandbox') sandbox = true;
  else if (arg === '--manual-only') manualOnly = true;
  else if (arg === '--help') {
    console.log('Usage: npm run test:live -- [--sandbox] [--platform freshdesk|freshservice] [--integration ID] [--jira-connection ID|NAME] [--fresh-connection ID|NAME] [--keep] [--manual-only] [--timeout SECONDS] [--base-url URL] [--database PATH] [--list]\n--sandbox loads only .env.live-test and fixes the server/database targets. Sandbox disallows --integration, --jira-connection, --fresh-connection, --base-url, --database and --manual-only.\nThe Jira and Freshworks connections are read from the connections table of the database: the oldest of each type unless selected by id or name with --jira-connection/--fresh-connection or LIVE_JIRA_CONNECTION/LIVE_FRESH_CONNECTION. They must be the ones the selected integration uses.');
    console.log('--platform checks the selected Freshworks platform and filters the scenario list. --media adds sandbox attachment and inline-image cases and preserves all fixtures.');
    console.log('--image-next-to-text adds the sandbox check of a Freshworks description image next to text (JFSHD-105). --resync-whole-rule adds its forced Resync of EVERY link of the rule; --edit-next-to-image adds a Jira edit next to the image.');
    process.exit(0);
  }
  else if (arg === '--list') list = true;
  else if (arg === '--integration' || arg === '--base-url' || arg === '--database' || arg === '--timeout' || arg === '--jira-connection' || arg === '--fresh-connection' || arg === '--platform') {
    const value = args[++i]; if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
    if (arg === '--integration') integrationId = value;
    if (arg === '--base-url') baseUrl = value;
    if (arg === '--database') dbPath = value;
    if (arg === '--timeout') timeoutSeconds = Number(value);
    if (arg === '--jira-connection') jiraConnectionArg = value;
    if (arg === '--fresh-connection') freshConnectionArg = value;
    if (arg === '--platform') expectedPlatform = validateFreshPlatform(value);
  } else throw new Error(`Unknown option: ${arg}`);
}
if (media) {
  if (!sandbox) throw new Error('--media requires --sandbox');
  keep = true;
  checks.splice(checks.indexOf('jira_priority_to_fresh'), 0, ...mediaChecks.map(spec => spec.name));
}
// Optional typed custom field checks (JFSHD-106) and conditional row check (JFSHD-95): skipped without a suitable mapping, never required.
const optionalFieldChecks = [...customFieldChecks, conditionCheck];
checks.splice(checks.indexOf('jira_priority_to_fresh'), 0, ...optionalFieldChecks);
if ((resyncWholeRule || editNextToImage) && !imageNextToText) throw new Error('--resync-whole-rule and --edit-next-to-image require --image-next-to-text');
if (imageNextToText) {
  if (!sandbox) throw new Error('--image-next-to-text requires --sandbox');
  // Last: its forced Resync covers every link of the rule, including this run's pair.
  checks.push(imageNextToTextCheck);
}
if (list) {
  fs.writeSync(process.stdout.fd, checksForPlatform(expectedPlatform).join('\n') + '\n');
  process.exit(0);
}
if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 10 || timeoutSeconds > 3600) throw new Error('--timeout must be between 10 and 3600 seconds');
const dotenv = require('dotenv');
if (sandbox && (integrationId || baseUrl || dbPath || manualOnly || jiraConnectionArg || freshConnectionArg)) throw new Error('Sandbox disallows target overrides and --manual-only');
const profile = sandbox ? loadSandboxProfile(root) : null;
if (profile) {
  if (expectedPlatform && expectedPlatform !== profile.freshPlatform) throw new Error('--platform must match LIVE_TEST_FRESH_PLATFORM in .env.live-test');
  integrationId = profile.integrationId; baseUrl = profile.baseUrl; dbPath = profile.dbPath;
  const release = acquireSandboxLock(root);
  process.once('exit', release);
}
const envFile = path.join(root, '.env');
const env = profile ? profile.env : fs.existsSync(envFile) ? dotenv.parse(fs.readFileSync(envFile)) : {};
const setting = name => profile ? env[name] : process.env[name] ?? env[name];
const token = setting('MANAGEMENT_API_TOKEN');
baseUrl = baseUrl || `http://127.0.0.1:${setting('PORT') || 3000}`;
const origin = new URL(baseUrl);
if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.search || origin.hash) throw new Error('Invalid --base-url');
if (origin.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)) throw new Error('Non-loopback management URLs require HTTPS');
if (!token && setting('ALLOW_INSECURE_LOCAL') !== 'true') throw new Error('MANAGEMENT_API_TOKEN is required');
dbPath = path.resolve(root, dbPath || setting('DB_PATH') || './data/sync.db');
const dist = path.join(root, 'dist/services');
const settingsCryptoPath = path.join(root, 'dist/db/settingsCrypto.js');
if (!fs.existsSync(path.join(dist, 'jira/jiraClient.js')) || !fs.existsSync(path.join(dist, 'freshservice/freshClient.js')) || !fs.existsSync(settingsCryptoPath)) throw new Error('Compiled provider clients missing; run npm run build first');
const [{ JiraClient }, { FreshClient }, { isWithinSchedule }, { InlineImageService }, { closesFreshTicket, addFreshResolveFields }, { decryptSetting, deriveSettingsKey, isEncryptedSetting }, { adfToText, htmlToAdf, textToAdf }, { matchesTriggerFilters }, { classifyFreshField }] = await Promise.all([
  import(pathToFileURL(path.join(dist, 'jira/jiraClient.js')).href),
  import(pathToFileURL(path.join(dist, 'freshservice/freshClient.js')).href),
  import(pathToFileURL(path.join(dist, 'sync/scheduleHelper.js')).href),
  import(pathToFileURL(path.join(dist, 'sync/inlineImageService.js')).href),
  import(pathToFileURL(path.join(dist, 'sync/freshResolveFields.js')).href),
  import(pathToFileURL(settingsCryptoPath).href),
  import(pathToFileURL(path.join(dist, 'jira/adfHelper.js')).href),
  import(pathToFileURL(path.join(dist, 'sync/triggerFilters.js')).href),
  import(pathToFileURL(path.join(dist, 'sync/fieldMapping.js')).href)
]);
const Database = require('better-sqlite3');
const sqlite = new Database(dbPath, { readonly: true, fileMustExist: true });
let jiraConnection, freshConnection, commentConnections;
try {
  const decode = value => {
    if (!isEncryptedSetting(value)) return value;
    const secret = setting('SETTINGS_ENCRYPTION_KEY')?.trim();
    if (!secret) throw new Error('SETTINGS_ENCRYPTION_KEY is required to read stored credentials');
    return decryptSetting(value, deriveSettingsKey(secret));
  };
  const stored = listConnections(sqlite);
  let assignedConnections = null;
  if (profile && integrationId) {
    try {
      assignedConnections = sqlite.prepare('SELECT jira_connection_id, fresh_connection_id FROM integrations WHERE id = ?').get(integrationId) ?? null;
    } catch {
      assignedConnections = null;
    }
  }
  const jiraSelector = jiraConnectionArg ?? (setting('LIVE_JIRA_CONNECTION')?.trim() || (profile ? assignedConnections?.jira_connection_id : undefined));
  const freshSelector = freshConnectionArg ?? (setting('LIVE_FRESH_CONNECTION')?.trim() || (profile ? assignedConnections?.fresh_connection_id : undefined));
  jiraConnection = loadConnection(selectConnection(stored, 'jira', jiraSelector), decode);
  freshConnection = loadConnection(selectConnection(stored, 'fresh', freshSelector), decode);
  const authors = profile && selectSandboxCommentAuthors(stored, profile.env, profile.freshPlatform);
  if (authors) commentConnections = { jira: loadConnection(authors.jira, decode), fresh: loadConnection(authors.fresh, decode) };
} finally { sqlite.close(); }
const jiraConfig = jiraConnection.config, freshConfig = freshConnection.config;
const freshPlatform = validateFreshPlatform(freshConfig.platform);
const requestedPlatform = profile?.freshPlatform ?? expectedPlatform;
if (requestedPlatform && freshPlatform !== requestedPlatform) throw new Error(`Selected Freshworks connection uses ${freshPlatform}; expected ${requestedPlatform}`);
const selectedChecks = checksForPlatform(freshPlatform);
console.log(`Using Jira connection "${jiraConnection.name}" (${jiraConnection.id}) and ${freshPlatform} connection "${freshConnection.name}" (${freshConnection.id})`);
const jira = new JiraClient(jiraConfig), fresh = new FreshClient(freshConfig);
const prefix = `live-test-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
const outputDir = path.join(root, '.artifacts', 'live-tests', prefix);
fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 });
const outputPath = path.join(outputDir, 'run.json');
const report = { run: prefix, startedAt: new Date().toISOString(), keep, checks: {}, artifacts: { jira: [], fresh: [] }, jobs: [], cleanup: {}, limitations: [] };
report.profile = sandbox ? 'sandbox' : 'current';
report.freshPlatform = freshPlatform;
if (media) report.media = true;
if (imageNextToText) report.imageNextToText = { resyncWholeRule, editNextToImage };
report.connections = { jira: jiraConnection.name, fresh: freshConnection.name };
try {
  report.revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  report.dirty = Boolean(execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
} catch { report.revision = 'unknown'; }
const persist = () => { const tmp = `${outputPath}.tmp`; fs.writeFileSync(tmp, JSON.stringify(report, null, 2), { mode: 0o600 }); fs.renameSync(tmp, outputPath); };
const safeErrorMessages = {
  SANDBOX_TARGET_MISMATCH: 'Sandbox provider or project does not match .env.live-test; no test records were created.',
  SANDBOX_RULE_INVALID: 'Sandbox requires two-way LAST_WINS, attachments and unrestricted schedule.',
  SERVER_RESTART_REQUIRED: 'Running server must be rebuilt and restarted to provide the live-test API; run docker compose up -d --build.',
  SERVER_RESPONSE_INVALID: 'Running server returned an invalid live-test link response; rebuild and restart the server.',
  MAPPING_CHECK_INCOMPLETE: 'One or more mapping steps were unsupported or failed; see the recorded steps.',
  MAPPING_VALUE_NOT_OBSERVED: 'The expected mapped value was not observed before the live-test timeout.',
  SOURCE_CHANGED_DURING_TEST: 'The source value changed during verification; inspect concurrent edits and sync echo behavior.',
  UNSUPPORTED_FILTER: 'The selected rule contains a fixture filter that the live test cannot safely satisfy.',
  MEDIA_PREFLIGHT_FAILED: 'Media tests need both comment authors, inline-image sync, and matching new-item gates for staged descriptions.',
  IMAGE_NEXT_TO_TEXT_PREFLIGHT_FAILED: 'The image-next-to-text check needs inline-image sync, the Freshworks bot agent ID, and matching new-item gates for staged descriptions.',
  FIXTURE_TYPE_MISMATCH: 'The created ticket type did not match the integration ticket type.',
  COMMENT_SYNC_DISABLED: 'The selected rule must sync public comments and internal notes to run the four comment cases.',
  JIRA_COMMENT_AUTHOR_UNVERIFIED: 'The Jira comment author connection did not return an authenticated account ID.',
  FRESH_COMMENT_AUTHOR_UNVERIFIED: 'The Freshworks comment author connection did not return an authenticated agent ID.',
  COMMENT_BOT_IDENTITY_MISMATCH: 'The bot credentials or IDs did not match the identities configured for the selected rule.',
  JIRA_COMMENT_AUTHOR_IS_SYNC_BOT: 'The Jira comment author authenticates as the sync bot. Select a different Jira account.',
  FRESH_COMMENT_AUTHOR_IS_SYNC_BOT: 'The Freshworks comment author authenticates as the sync bot. Select a different agent.',
  COMMENT_DUPLICATE: 'A fixture record contains more than one copy of the test comment.',
  COMMENT_AUTHOR_MISMATCH: 'A test comment was returned with a different author than expected.',
  COMMENT_VISIBILITY_MISMATCH: 'A test comment was returned with different visibility than expected.',
  COMMENT_SOURCE_TIMEOUT: 'The original comment could not be verified before the deadline.',
  COMMENT_DESTINATION_TIMEOUT: 'The synchronized copy could not be verified before the deadline.',
  COMMENT_REPLAY_TIMEOUT: 'The original and its copy could not be verified after replay.',
  COMMENT_OPERATION_FAILED: 'A provider operation or manual sync failed during the comment check.',
  CUSTOM_FIELD_JOB_FAILED: 'A job of the pair failed while the typed custom field check waited for polling; see steps.',
  CUSTOM_FIELD_NOT_QUIET: 'A polled job wrote the custom field again, or a value changed, after the field was synced; see steps.'
};
const safeError = e => ({ name: typeof e?.name === 'string' ? e.name.slice(0, 80) : 'Error', status: Number(e?.response?.status || e?.status) || undefined,
  code: typeof e?.code === 'string' && /^[\w-]{1,40}$/.test(e.code) ? e.code : undefined,
  message: safeErrorMessages[e?.code] });
let interrupted = false, unresolvedSubmission = false, unresolvedCreate = false;
const onSignal = () => { interrupted = true; };
process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal);
const deadline = Date.now() + timeoutSeconds * 1000;
const checkAbort = () => { if (interrupted) throw new Error('Interrupted'); if (Date.now() >= deadline) throw new Error('Live test timed out'); };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const parseRetryAfterMs = (header, defaultDelayMs = 15000, maxDelayMs = 60000) => {
  if (!header) return defaultDelayMs;
  const raw = Array.isArray(header) ? header[0] : String(header);
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(maxDelayMs, Math.max(1000, Math.ceil(seconds * 1000)));
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) return Math.min(maxDelayMs, Math.max(1000, dateMs - Date.now()));
  return defaultDelayMs;
};
const attachRateLimitRetry = (providerClient, { maxRetries = 4, defaultDelayMs = 15000, maxDelayMs = 60000 } = {}) => {
  const axiosInstance = providerClient?.client;
  if (!axiosInstance?.interceptors?.response) return providerClient;
  axiosInstance.interceptors.response.use(undefined, async error => {
    const config = error?.config;
    if (error?.response?.status !== 429 || !config) throw error;
    const attempt = (config.__rateLimitRetries || 0) + 1;
    if (attempt > maxRetries) throw error;
    checkAbort();
    config.__rateLimitRetries = attempt;
    const delayMs = parseRetryAfterMs(error.response.headers?.['retry-after'], defaultDelayMs, maxDelayMs);
    await sleep(Math.min(delayMs, Math.max(1, deadline - Date.now())));
    checkAbort();
    return axiosInstance.request(config);
  });
  return providerClient;
};
attachRateLimitRetry(jira);
attachRateLimitRetry(fresh);
const rawStepDelay = Number(setting('LIVE_TEST_STEP_DELAY_MS'));
const stepDelayMs = Number.isFinite(rawStepDelay) && rawStepDelay >= 0 ? Math.min(rawStepDelay, 10000) : 400;
const api = async (method, endpoint, body, cleanup = false) => {
  if (!cleanup) checkAbort();
  const url = new URL(`${origin.pathname.replace(/\/$/, '')}/api${endpoint}`, origin.origin);
  const response = await fetch(url, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(cleanup ? 15000 : Math.max(1, Math.min(30000, deadline - Date.now()))) });
  if (!response.ok) { const error = new Error('Management API request failed'); error.status = response.status; throw error; }
  return response.json();
};
const record = (kind, id) => { if (!report.artifacts[kind].includes(id)) report.artifacts[kind].push(id); persist(); };
class Skip extends Error {}
const runCheck = async (name, fn) => {
  if (interrupted || Date.now() >= deadline) { report.checks[name] = { status: 'skipped', reason: interrupted ? 'Interrupted' : 'Timeout' }; persist(); return; }
  process.stdout.write(`${name}: `);
  try { const detail = await fn(); report.checks[name] = { status: 'passed', ...(detail || {}) }; }
  catch (e) { const steps = report.checks[name]?.steps; report.checks[name] = e instanceof Skip ? { status: 'skipped', reason: e.message } : { status: 'failed', error: safeError(e), ...(steps ? { steps } : {}) }; }
  console.log(report.checks[name].status); persist();
  if (stepDelayMs > 0 && !interrupted && Date.now() + stepDelayMs < deadline) await sleep(stepDelayMs);
};
const skip = reason => { throw new Skip(reason); };
const manual = async body => {
  checkAbort(); unresolvedSubmission = true; persist();
  const { jobId } = await api('POST', '/sync/manual', { integrationId, ...body });
  if (!jobId) throw new Error('Manual sync did not return a job ID');
  const job = { id: jobId, status: 'PENDING' }; report.jobs.push(job); unresolvedSubmission = false; persist();
  for (;;) {
    checkAbort(); const response = await api('GET', `/queue/jobs/${encodeURIComponent(jobId)}`);
    job.status = response.job?.status || 'UNKNOWN'; persist();
    if (job.status === 'COMPLETED') return jobId;
    if (job.status === 'FAILED') throw new Error('Manual sync job failed; inspect server job by ID');
    await sleep(Math.min(1000, Math.max(1, deadline - Date.now())));
  }
};
/** Queues a forced resync of one pair (JFSHD-104), waits for its job and returns its final status and log run (null without one). */
const resyncPair = async (linkId, direction) => {
  checkAbort();
  const { jobId } = await api('POST', `/integrations/${encodeURIComponent(integrationId)}/links/${encodeURIComponent(linkId)}/resync`, { direction });
  if (!jobId) throw new Error('Resync did not return a job ID');
  const job = { id: jobId, status: 'PENDING' }; report.jobs.push(job); persist();
  while (!['COMPLETED', 'FAILED'].includes(job.status)) {
    await sleep(Math.min(1000, Math.max(1, deadline - Date.now())));
    checkAbort(); job.status = (await api('GET', `/queue/jobs/${encodeURIComponent(jobId)}`)).job?.status || 'UNKNOWN'; persist();
  }
  const [run] = (await api('GET', `/logs/runs?runId=${encodeURIComponent(jobId)}`)).runs || [];
  return { jobId, status: job.status, run: run ?? null };
};
const findLink = async (key, cleanup = false) => (await api('GET', `/integrations/${encodeURIComponent(integrationId)}/links?jiraKey=${encodeURIComponent(key)}`, undefined, cleanup)).link;
const findMediaLink = async (identifiers, finalRead = false) => (await api('GET', `/integrations/${encodeURIComponent(integrationId)}/links?${new URLSearchParams(identifiers)}`, undefined, finalRead)).link;
/** Links of pairs created by a check other than fixture_and_link; cleanup removes them once both records are deleted. */
const scenarioLinks = [];
/** Removes a link whose two records were deleted; a running job (409) is waited out for up to 30 s. */
const deleteLink = async id => {
  const until = Date.now() + 30000;
  for (;;) {
    try {
      await api('DELETE', `/integrations/${encodeURIComponent(integrationId)}/links/${encodeURIComponent(id)}`, undefined, true);
      return 'deleted';
    } catch (e) {
      if (e.status === 404) return 'already absent';
      if (e.status === 409 && Date.now() < until) { await sleep(1000); continue; }
      return { status: 'failed', error: safeError(e) };
    }
  }
};
const activeFilters = config => !config ? [] : Array.isArray(config) ? config : [...(config.all || []), ...(config.newItems || []), ...(config.synced || [])];
const allowsMapping = (rule, direction) => {
  const mappings = (rule.fieldMappings || []).filter(m => ['summary', 'title'].includes(m.jiraField) && ['subject', 'title'].includes(m.freshField));
  if (!mappings.length) return true;
  return mappings.some(m => m.direction !== (direction === 'JIRA_TO_FRESH' ? 'FRESH_TO_JIRA' : 'JIRA_TO_FRESH') && m.syncOnUpdate !== false && !m.valueMapping?.length);
};
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0mUAAAAASUVORK5CYII=', 'base64');
let rule, jiraKey, freshId, linkId, jiraAttachment, freshAttachment, commentAuthors;
const readJiraComments = async () => (await jira.getComments(jiraKey)).map(comment => {
  const flag = comment.properties?.find(property => property.key === 'sd.public.comment');
  let visibility = 'unflagged';
  if (comment.visibility || flag?.value?.internal === true) visibility = 'private';
  else if (flag?.value?.internal === false) visibility = 'public';
  else if (flag) visibility = 'unknown';
  return { authorId: comment.author?.accountId, text: adfToText(comment.body), visibility };
});
const readFreshNotes = async () => (await fresh.getConversations(freshId)).map(note => ({
  authorId: note.user_id,
  text: note.body_text || adfToText(htmlToAdf(note.body || '')),
  visibility: note.private === true ? 'private' : note.private === false ? 'public' : 'unknown'
}));
const waitForComment = async predicate => {
  const until = Math.min(deadline, Date.now() + 30_000);
  while (Date.now() < until) {
    checkAbort();
    if (await predicate()) return true;
    await sleep(Math.min(1000, Math.max(1, until - Date.now())));
  }
  return false;
};
/** Provider reads can lag writes. Once the source value is visible, never mask a later change. */
const waitForSourceTitle = async (title, getSource) => {
  for (;;) {
    if (interrupted) throw new Error('Interrupted');
    if (Date.now() >= deadline) throw Object.assign(new Error('Source write not observed'), { code: 'MAPPING_VALUE_NOT_OBSERVED' });
    if (await getSource() === title) return;
    await sleep(Math.min(1000, Math.max(1, deadline - Date.now())));
  }
};
const waitForMappedTitle = async (title, getSource, getTarget, scheduleRule) => {
  for (;;) {
    if (interrupted) throw new Error('Interrupted');
    if (Date.now() >= deadline) throw Object.assign(new Error('Expected mapped value not observed'), { code: 'MAPPING_VALUE_NOT_OBSERVED' });
    if (scheduleRule && !isWithinSchedule(scheduleRule, new Date()).allowed) skip('Rule operating schedule closed during polling');
    const source = await getSource();
    if (source !== title) throw Object.assign(new Error('Source changed during live test'), { code: 'SOURCE_CHANGED_DURING_TEST' });
    if (await getTarget() === title) {
      if (await getSource() !== title) throw Object.assign(new Error('Source changed during live test'), { code: 'SOURCE_CHANGED_DURING_TEST' });
      return;
    }
    await sleep(Math.min(1000, Math.max(1, deadline - Date.now())));
  }
};
persist();
try {
  const { connections: serverConnections = [] } = await api('GET', '/connections');
  const normalized = value => String(value || '').trim().replace(/\/+$/, '').toLowerCase();
  const serverJira = serverConnections.find(c => c.id === jiraConnection.id)?.config;
  const serverFresh = serverConnections.find(c => c.id === freshConnection.id)?.config;
  if (!serverJira || !serverFresh || normalized(serverJira.baseUrl) !== normalized(jiraConfig.baseUrl) ||
      normalized(serverJira.email) !== normalized(jiraConfig.email) || normalized(serverFresh.domain) !== normalized(freshConfig.domain) ||
      serverFresh.platform !== freshConfig.platform) {
    throw new Error('Management server connections differ from selected database');
  }
  const listing = await api('GET', '/integrations');
  const rules = listing.integrations || [];
  if (!integrationId) {
    const enabled = rules.filter(r => r.enabled);
    if (enabled.length !== 1) throw new Error('Specify --integration when the server does not have exactly one enabled integration');
    integrationId = enabled[0].id;
  }
  rule = await api('GET', `/integrations/${encodeURIComponent(integrationId)}`);
  if (!rule.enabled) throw new Error('Selected integration is disabled');
  if (rule.jiraConnectionId !== jiraConnection.id || rule.freshConnectionId !== freshConnection.id) {
    throw new Error('The selected integration uses other connections than the ones selected for the live test; select its Jira and Freshworks connections with --jira-connection and --fresh-connection (or LIVE_JIRA_CONNECTION and LIVE_FRESH_CONNECTION)');
  }
  if (profile) assertSandboxTargets(profile, jiraConfig, freshConfig, rule);
  if (media && (!commentConnections || !freshConfig.serviceAgentId || rule.syncInlineImages === false || !mediaStagingAllowed(rule, matchesTriggerFilters, profile.mediaGates))) {
    throw Object.assign(new Error('Media sandbox preflight failed'), { code: 'MEDIA_PREFLIGHT_FAILED' });
  }
  if (imageNextToText && (!freshConfig.serviceAgentId || rule.syncInlineImages === false || !mediaStagingAllowed(rule, matchesTriggerFilters, profile.mediaGates))) {
    throw Object.assign(new Error('Image next to text preflight failed'), { code: 'IMAGE_NEXT_TO_TEXT_PREFLIGHT_FAILED' });
  }
  report.integrationId = integrationId; persist();
  let probe;
  try {
    probe = await api('GET', `/integrations/${encodeURIComponent(integrationId)}/links?jiraKey=${encodeURIComponent(`${prefix}-preflight`)}`);
  } catch (error) {
    if (error?.status === 404) throw Object.assign(new Error('Live-test API unavailable'), { code: 'SERVER_RESTART_REQUIRED', status: 404 });
    throw error;
  }
  if (!probe || !Object.hasOwn(probe, 'link') || probe.link !== null) {
    throw Object.assign(new Error('Invalid live-test API response'), { code: 'SERVER_RESPONSE_INVALID' });
  }
  if (commentConnections) {
    if (!rule.syncComments || !rule.syncInternalNotes) throw new CommentCheckError('COMMENT_SYNC_DISABLED');
    assertSandboxTargets(profile, commentConnections.jira.config, commentConnections.fresh.config, rule);
    const jiraAuthor = attachRateLimitRetry(new JiraClient(commentConnections.jira.config));
    const freshAuthor = attachRateLimitRetry(new FreshClient(commentConnections.fresh.config));
    const ids = await verifyCommentAuthors({ jiraAuthor, freshAuthor, jiraBot: jira, freshBot: fresh,
      jiraBotId: jiraConfig.serviceAccountId, freshBotId: freshConfig.serviceAgentId });
    commentAuthors = { jiraAuthor, freshAuthor, ids };
    report.commentConnections = { jira: commentConnections.jira.name, fresh: commentConnections.fresh.name };
  }
  report.preflight = 'passed'; persist();
  await runCheck('fixture_and_link', async () => {
    if (rule.direction === 'FRESH_TO_JIRA') skip('Rule does not allow Jira-to-Fresh creation');
    const expectedTicketType = rule.freshTicketType?.trim() || (freshPlatform === 'freshservice' ? 'Incident' : undefined);
    if (freshPlatform === 'freshservice' && expectedTicketType.toLowerCase() !== 'incident') skip('Freshservice catalog Service Request creation is not supported');
    const filters = activeFilters(rule.triggerFilters?.jiraFilters);
    if (filters.some(f => Array.isArray(f?.conditions))) skip('Grouped trigger filters cannot be satisfied by the test fixture');
    const components = filters.filter(f => /^(fields\.)?components(?:\.name)?$/i.test(f.field) && ['EQUALS', 'CONTAINS'].includes((f.operator || 'CONTAINS').toUpperCase()));
    const createFields = {};
    const labelFilters = filters.filter(f => /^(fields\.)?labels$/i.test(f.field));
    const labels = [...new Set(labelFilters.filter(f => ['EQUALS', 'CONTAINS', 'STARTS_WITH'].includes((f.operator || 'CONTAINS').toUpperCase()))
      .map(f => String(f.value ?? '').trim()))];
    if (labels.some(label => !label || /\s/.test(label)) || !matchesTriggerFilters({ fields: { labels } }, labelFilters)) {
      skip('Configured Jira label filters could not be satisfied by the test fixture');
    }
    if (labels.length) createFields.labels = labels;
    if (components.length) {
      const result = await jira.client.get(`/rest/api/3/project/${encodeURIComponent(rule.jiraProjectKey)}/components`);
      const available = result.data || [];
      const selected = [];
      for (const filter of components) {
        const target = String(filter.value).trim().toLowerCase();
        const found = available.find(c => (filter.operator || 'CONTAINS').toUpperCase() === 'EQUALS' ? String(c.name).toLowerCase() === target : String(c.name).toLowerCase().includes(target));
        if (!found?.id) skip('Required Jira component could not be resolved in the selected project');
        if (!selected.some(c => c.id === String(found.id))) selected.push({ id: String(found.id) });
      }
      createFields.components = selected;
    }
    unresolvedCreate = true; report.createOutcome = 'pending'; persist();
    const issue = await jira.createIssue({ projectKey: rule.jiraProjectKey, issueType: rule.jiraIssueType, summary: `${prefix} source`, description: `${prefix} test fixture`, customFields: createFields });
    jiraKey = issue.key; record('jira', jiraKey); unresolvedCreate = false; report.createOutcome = 'created'; persist();
    await manual({ jiraKey });
    const link = await findLink(jiraKey);
    if (!link) skip('No link created: inspect current trigger filters, creation defaults, and provider validation');
    assert.equal(link.integrationId, integrationId); assert.equal(link.jiraIssueKey, jiraKey);
    freshId = link.freshTicketId; linkId = link.id; report.linkId = linkId; record('fresh', freshId);
    const ticket = await fresh.getTicket(freshId);
    if (expectedTicketType && ticket.type?.trim().toLowerCase() !== expectedTicketType.toLowerCase()) {
      throw Object.assign(new Error('Unexpected fixture ticket type'), { code: 'FIXTURE_TYPE_MISMATCH' });
    }
    return { jiraKey, freshTicketId: freshId, ticketType: ticket.type ?? null };
  });
  const needPair = () => { if (!jiraKey || !freshId) skip('Fixture did not produce a link'); };
  await runCheck('automatic_polling', async () => {
    needPair();
    if (manualOnly) skip('Automatic polling check disabled with --manual-only');
    if (rule.direction === 'FRESH_TO_JIRA' || rule.conflictResolution === 'FRESH_WINS' || !allowsMapping(rule, 'JIRA_TO_FRESH')) skip('Current direction, authority or title mapping prevents this update');
    if (!isWithinSchedule(rule, new Date()).allowed) skip('Rule is outside its operating schedule');
    const title = `${prefix} polling`;
    await jira.updateIssue(jiraKey, { summary: title });
    await waitForSourceTitle(title, async () => (await jira.getIssue(jiraKey)).fields?.summary);
    await waitForMappedTitle(title, async () => (await jira.getIssue(jiraKey)).fields?.summary,
      async () => (await fresh.getTicket(freshId)).subject, rule);
  });
  await runCheck('jira_title_update', async () => {
    needPair(); if (rule.direction === 'FRESH_TO_JIRA' || rule.conflictResolution === 'FRESH_WINS' || !allowsMapping(rule, 'JIRA_TO_FRESH')) skip('Current direction, authority or title mapping prevents this update');
    const title = `${prefix} jira-edit`; await jira.updateIssue(jiraKey, { summary: title });
    await waitForSourceTitle(title, async () => (await jira.getIssue(jiraKey)).fields?.summary);
    await manual({ jiraKey });
    await waitForMappedTitle(title, async () => (await jira.getIssue(jiraKey)).fields?.summary,
      async () => (await fresh.getTicket(freshId)).subject);
  });
  await runCheck('replay_no_duplicate', async () => {
    needPair(); const before = await findLink(jiraKey); await manual({ jiraKey }); const after = await findLink(jiraKey);
    assert.equal(after?.freshTicketId, freshId); assert.equal(after?.id, before?.id);
    const since = new Date(Date.parse(report.startedAt) - 300000).toISOString();
    const found = new Set();
    let complete = false;
    for (let page = 1; page <= 100; page++) {
      checkAbort();
      const tickets = await fresh.getUpdatedTickets(since, page, { workspaceId: rule.freshWorkspaceId });
      for (const ticket of tickets) if (String(ticket.subject || '').includes(prefix)) found.add(Number(ticket.id));
      if (tickets.length < 30) { complete = true; break; }
    }
    if (!complete) skip('Freshworks duplicate scan exceeded 100 pages; link remained stable');
    assert.deepEqual([...found], [Number(freshId)]);
  });
  await runCheck('fresh_title_update', async () => {
    needPair(); if (rule.direction === 'JIRA_TO_FRESH' || rule.conflictResolution === 'JIRA_WINS' || !allowsMapping(rule, 'FRESH_TO_JIRA')) skip('Current direction, authority or title mapping prevents this update');
    const title = `${prefix} fresh-edit`; await fresh.updateTicket(freshId, { subject: title });
    await waitForSourceTitle(title, async () => (await fresh.getTicket(freshId)).subject);
    await manual({ freshTicketId: freshId });
    await waitForMappedTitle(title, async () => (await fresh.getTicket(freshId)).subject,
      async () => (await jira.getIssue(jiraKey)).fields?.summary);
  });
  await runCheck('jira_attachment_to_fresh', async () => {
    needPair(); if (!rule.syncAttachments || rule.direction === 'FRESH_TO_JIRA') skip('Jira-to-Fresh attachment sync is disabled');
    const filename = `${prefix}.png`;
    const uploaded = await jira.addAttachment(jiraKey, filename, png);
    jiraAttachment = Array.isArray(uploaded) ? uploaded[0] : uploaded;
    assert.ok(jiraAttachment?.content);
    await manual({ jiraKey });
    const conversations = await fresh.getConversations(freshId);
    freshAttachment = conversations.flatMap(c => c.attachments || []).find(a => (a.name || a.file_name) === filename);
    assert.ok(freshAttachment, 'Transferred attachment was not found in Freshworks conversations');
  });
  await runCheck('jira_attachment_download', async () => { needPair(); if (!jiraAttachment?.content) skip('No Jira test attachment available'); assert.deepEqual(await jira.downloadAttachment(jiraAttachment.content), png); });
  await runCheck('fresh_attachment_download', async () => { needPair(); const url = freshAttachment?.attachment_url || freshAttachment?.content_url || freshAttachment?.url; if (!url) skip('No transferred Freshworks attachment URL available'); assert.deepEqual(await fresh.downloadAttachment(url), png); });
  if (selectedChecks.includes('fresh_attachment_api_download')) {
    await runCheck('fresh_attachment_api_download', async () => {
      needPair();
      if (!freshAttachment?.id) skip('No transferred Freshworks attachment available');
      assert.deepEqual(await fresh.downloadAttachment(`/api/v2/attachments/${freshAttachment.id}`), png);
    });
  }
  await runCheck('fresh_inline_metadata_download', async () => {
    needPair();
    if (!freshAttachment?.id) skip('No transferred Freshworks attachment available');
    // Exercise resolution with a real conversation attachment and a hostile src. The upload
    // sink stays in memory: this does not publish private conversation media to Jira.
    let uploads = 0;
    const sink = { addAttachment: async (_key, _filename, bytes) => {
      assert.deepEqual(bytes, png); uploads++; return [{ id: 'live-inline-sink' }];
    } };
    const result = await new InlineImageService().processFreshHtmlImagesForJira(
      `<img data-id="${freshAttachment.id}" src="/api/v2/agents">`, jiraKey, sink, fresh,
      undefined, [freshAttachment]);
    assert.equal(uploads, 1); assert.equal(result.downloadedCount, 1);
    assert.ok(!result.transformedHtml.includes('/api/v2/agents'));
    return { scope: 'Real conversation attachment metadata; synthetic HTML and in-memory upload sink' };
  });
  await runCheck('bot_comments_and_private_notes', async () => {
    if (!commentAuthors) skip('Configure both sandbox comment author connections to exercise comment sync');
    needPair();
    const { jiraAuthor, freshAuthor, ids } = commentAuthors;
    const steps = [];
    report.checks.bot_comments_and_private_notes = { status: 'running', steps }; persist();
    await runCommentScenario({
      prefix, ...ids,
      addJira: (body, isPrivate) => jiraAuthor.client.post(`/rest/api/3/issue/${encodeURIComponent(jiraKey)}/comment`, {
        body: textToAdf(body), properties: [{ key: 'sd.public.comment', value: { internal: isPrivate } }]
      }),
      addFresh: (body, isPrivate) => freshAuthor.addNote(freshId, body, isPrivate),
      readJira: readJiraComments, readFresh: readFreshNotes,
      syncJira: () => manual({ jiraKey }), syncFresh: () => manual({ freshTicketId: freshId }),
      wait: waitForComment, record: step => { steps.push(step); persist(); }
    });
    return { steps, scope: 'Issue comment and ticket note API visibility' };
  });
  if (media) {
    for (const spec of mediaChecks) {
      await runCheck(spec.name, async () => {
        if (spec.kind !== 'description') needPair();
        return mediaScenarioRunner({ jira, fresh, freshPlatform, ...commentAuthors, rule, requesterId: freshConfig.serviceAgentId,
          prefix, png, pair: { jiraKey, freshId }, mediaGates: profile.mediaGates, manual, resyncPair, findLink: findMediaLink, record, adfToText, textToAdf, checkAbort,
          save: detail => { report.checks[spec.name] = { status: 'running', ...detail }; persist(); } })(spec);
      });
    }
  }
  // Values of the field checks: numbers compare as numbers, everything else as case-insensitive text.
  const equalValue = (a, b) => typeof a === 'number' || typeof b === 'number'
    ? Number(a) === Number(b) : String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
  const waitSource = async (expected, read) => {
    const until = Math.min(deadline, Date.now() + 30000);
    for (;;) {
      checkAbort(); if (equalValue(await read(), expected)) return;
      if (Date.now() >= until) throw Object.assign(new Error('Source value not observed'), { code: 'MAPPING_VALUE_NOT_OBSERVED' });
      await sleep(Math.min(1000, Math.max(1, deadline - Date.now())));
    }
  };
  const waitMapped = async (source, target, getSource, getTarget) => {
    const until = Math.min(deadline, Date.now() + 30000);
    for (;;) {
      checkAbort();
      if (!equalValue(await getSource(), source)) throw Object.assign(new Error('Source changed'), { code: 'SOURCE_CHANGED_DURING_TEST' });
      if (equalValue(await getTarget(), target)) {
        if (!equalValue(await getSource(), source)) throw Object.assign(new Error('Source changed'), { code: 'SOURCE_CHANGED_DURING_TEST' });
        return;
      }
      if (Date.now() >= until) throw Object.assign(new Error('Mapped value not observed'), { code: 'MAPPING_VALUE_NOT_OBSERVED' });
      await sleep(Math.min(1000, Math.max(1, deadline - Date.now())));
    }
  };
  // Typed custom fields (JFSHD-106): optional, skipped without a suitable mapping. Before the status checks, which can close the pair.
  let customScenarios;
  for (const type of customFieldTypes) {
    const name = `fresh_custom_${type}_to_jira`;
    await runCheck(name, async () => {
      needPair();
      // Optional: never take the time the required priority and status checks after it need.
      if (deadline - Date.now() < (3 * (Number(rule.pollingIntervalSeconds) || 120) + 120) * 1000) skip('Not enough time left before the required checks; raise --timeout');
      if (!customScenarios) {
        customScenarios = customFieldScenarios(rule, await jira.getEditMeta(jiraKey), { prefix, classifyFreshField });
        for (const entry of customScenarios.filter(entry => entry.jiraField && !entry.type)) report.limitations.push(`Typed custom field check: ${entry.jiraField} (${entry.reason})`);
      }
      const entries = customScenarios.filter(entry => !entry.jiraField || entry.type === type);
      const scenarios = entries.filter(entry => !entry.reason);
      if (!scenarios.length) skip(entries.find(entry => entry.reason)?.reason || `No Freshworks -> Jira mapping to a Jira ${type} field`);
      const steps = [];
      report.checks[name] = { status: 'running', steps }; persist();
      const since = Date.now();
      const readTicket = () => fresh.getTicket(freshId);
      const readIssue = async () => (await jira.getIssue(jiraKey)).fields;
      let incomplete = false;
      for (const scenario of scenarios) {
        const field = { jiraField: scenario.jiraField, freshField: scenario.freshField, steps: [] };
        steps.push(field); persist();
        const failures = await runFieldScenario({ mappings: scenario.mappings, checkAbort, waitSource, waitMapped,
          readSource: async () => scenario.readFresh(await readTicket()), readTarget: async () => scenario.readJira(await readIssue()),
          writeSource: async value => { checkAbort(); await fresh.updateTicket(freshId, scenario.freshUpdate(value)); },
          sync: () => manual({ freshTicketId: freshId }),
          record: step => { if (!field.steps.includes(step)) field.steps.push(step); persist(); } });
        if (failures.length) incomplete = true;
      }
      if (incomplete) throw Object.assign(new Error('One or more values could not be verified'), { code: 'MAPPING_CHECK_INCOMPLETE' });
      // No echo: two polling cycles later no job of the pair lists the field and both values are unchanged.
      const notChecked = manualOnly ? 'Polling disabled with --manual-only'
        : (await api('GET', '/settings/maintenance')).paused ? 'Maintenance pause holds polling'
          : !isWithinSchedule(rule, new Date()).allowed ? 'Rule is outside its operating schedule' : undefined;
      if (notChecked) { steps.push({ step: 'no_echo', status: 'not_checked', reason: notChecked }); return { steps }; }
      const quiet = await customFieldQuiet({ api, integrationId, pair: { jiraKey, freshId, integrationId },
        directions: rule.direction === 'BIDIRECTIONAL' ? ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] : [rule.direction],
        since, settledAt: Date.now(), exclude: new Set(report.jobs.map(job => job.id)),
        echoFields: { jira: scenarios.flatMap(scenario => scenario.echoFields.jira), fresh: [...new Set(scenarios.flatMap(scenario => scenario.echoFields.fresh))] },
        pause: () => sleep(Math.min(1000, Math.max(1, deadline - Date.now()))), checkAbort, pairJobs });
      const ticket = await readTicket(), issue = await readIssue();
      const changed = scenarios.filter((scenario, index) => {
        const last = steps[index].steps.at(-1);
        return !equalValue(scenario.readFresh(ticket), last.source) || !equalValue(scenario.readJira(issue), last.target);
      }).map(scenario => scenario.jiraField);
      steps.push({ step: 'no_echo', ...quiet, changed }); persist();
      if (quiet.failedJobs.length) throw Object.assign(new Error('Job of the pair failed'), { code: 'CUSTOM_FIELD_JOB_FAILED' });
      if (quiet.echoes.length || changed.length) throw Object.assign(new Error('Custom field written again'), { code: 'CUSTOM_FIELD_NOT_QUIET' });
      return { steps };
    });
  }
  // Conditional field mapping row (JFSHD-95): optional like the typed checks, and before the status checks for the same reason.
  await runCheck(conditionCheck, async () => {
    needPair();
    if (deadline - Date.now() < (3 * (Number(rule.pollingIntervalSeconds) || 120) + 120) * 1000) skip('Not enough time left before the required checks; raise --timeout');
    const scenario = conditionScenario(rule, await jira.getEditMeta(jiraKey), { prefix, classifyFreshField });
    if (scenario.reason) skip(scenario.reason);
    const steps = [];
    report.checks[conditionCheck] = { status: 'running', steps }; persist();
    const since = Date.now();
    const readTicket = () => fresh.getTicket(freshId);
    const readSource = async () => scenario.readFresh(await readTicket());
    const readTarget = async () => scenario.readJira((await jira.getIssue(jiraKey)).fields);
    const failures = await runConditionScenario({ scenario, readSource, readTarget, checkAbort, waitSource, waitMapped,
      readCondition: async () => scenario.readCondition(await readTicket()),
      write: async changes => { checkAbort(); await fresh.updateTicket(freshId, scenario.freshUpdate(changes)); },
      sync: () => manual({ freshTicketId: freshId }),
      record: step => { if (!steps.includes(step)) steps.push(step); persist(); } });
    if (failures.length) throw Object.assign(new Error('The condition switch could not be verified'), { code: 'MAPPING_CHECK_INCOMPLETE' });
    const notChecked = manualOnly ? 'Polling disabled with --manual-only'
      : (await api('GET', '/settings/maintenance')).paused ? 'Maintenance pause holds polling'
        : !isWithinSchedule(rule, new Date()).allowed ? 'Rule is outside its operating schedule' : undefined;
    if (notChecked) { steps.push({ step: 'no_echo', status: 'not_checked', reason: notChecked }); return { steps }; }
    const quiet = await customFieldQuiet({ api, integrationId, pair: { jiraKey, freshId, integrationId },
      directions: rule.direction === 'BIDIRECTIONAL' ? ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] : [rule.direction],
      since, settledAt: Date.now(), exclude: new Set(report.jobs.map(job => job.id)), echoFields: scenario.echoFields,
      pause: () => sleep(Math.min(1000, Math.max(1, deadline - Date.now()))), checkAbort, pairJobs });
    const last = scenario.sources[1];
    const changed = equalValue(await readSource(), last) && equalValue(await readTarget(), last) ? [] : [scenario.jiraField];
    steps.push({ step: 'no_echo', ...quiet, changed }); persist();
    if (quiet.failedJobs.length) throw Object.assign(new Error('Job of the pair failed'), { code: 'CUSTOM_FIELD_JOB_FAILED' });
    if (quiet.echoes.length || changed.length) throw Object.assign(new Error('Conditional field written again'), { code: 'CUSTOM_FIELD_NOT_QUIET' });
    return { jiraField: scenario.jiraField, freshField: scenario.freshField, conditionField: scenario.conditionField, steps };
  });
  // Status changes come last: some workflows close the fixture and restrict further edits.
  for (const [name, field, direction] of [
    ['jira_priority_to_fresh', 'priority', 'JIRA_TO_FRESH'],
    ['fresh_priority_to_jira', 'priority', 'FRESH_TO_JIRA'],
    ['jira_status_to_fresh', 'status', 'JIRA_TO_FRESH'],
    ['fresh_status_to_jira', 'status', 'FRESH_TO_JIRA']
  ]) {
    await runCheck(name, async () => {
      needPair();
      let mappings;
      try { mappings = fieldScenario(rule, field, direction); }
      catch (error) { if (error instanceof UnsupportedFieldCheck) skip(error.message); throw error; }
      const jiraOrigin = direction === 'JIRA_TO_FRESH';
      const readJira = async () => (await jira.getIssue(jiraKey)).fields?.[field]?.name;
      const readFresh = async () => Number((await fresh.getTicket(freshId))[field]);
      const readSource = jiraOrigin ? readJira : readFresh;
      const readTarget = jiraOrigin ? readFresh : readJira;
      const writeSource = async value => {
        checkAbort();
        if (!jiraOrigin) {
          const target = mappings.find(mapping => equalValue(mapping.source, value))?.target;
          if (field === 'priority') {
            const priorities = await jira.getAllPriorities();
            if (!priorities.some(item => equalValue(item.name, target))) throw new UnsupportedFieldCheck('Jira priority is unavailable');
          } else if (!equalValue(await readJira(), target)) {
            const transitions = await jira.getTransitions(jiraKey);
            if (!transitions.some(item => equalValue(item.to?.name, target))) throw new UnsupportedFieldCheck('Jira status is unreachable from the current workflow state');
          }
          const update = { [field]: value };
          // Like an agent on an instance with closure rules: a closing update carries the rule's resolve fields.
          if (field === 'status' && closesFreshTicket(update)) addFreshResolveFields(update, rule.freshResolveFields, await fresh.getTicket(freshId), jiraKey);
          await fresh.updateTicket(freshId, update); return;
        }
        if (field === 'priority') {
          const priorities = await jira.getAllPriorities();
          const priority = priorities.find(item => String(item.name).toLowerCase() === String(value).toLowerCase());
          if (!priority) throw new UnsupportedFieldCheck('Jira priority is unavailable');
          await jira.updateIssue(jiraKey, { priority: { name: priority.name } });
        } else {
          const transitions = await jira.getTransitions(jiraKey);
          const transition = transitions.find(item => String(item.to?.name || '').toLowerCase() === String(value).toLowerCase());
          if (!transition) throw new UnsupportedFieldCheck('Jira status is unreachable from the current workflow state');
          await jira.client.post(`/rest/api/3/issue/${encodeURIComponent(jiraKey)}/transitions`, { transition: { id: transition.id } });
        }
      };
      const steps = [];
      report.checks[name] = { status: 'running', steps }; persist();
      const failures = await runFieldScenario({ mappings, readSource, readTarget, writeSource, checkAbort,
        sync: () => manual(jiraOrigin ? { jiraKey } : { freshTicketId: freshId }), waitSource, waitMapped,
        record: step => { const index = steps.indexOf(step); if (index < 0) steps.push(step); persist(); } });
      if (failures.length) {
        throw Object.assign(new Error('One or more mappings could not be verified'), { code: 'MAPPING_CHECK_INCOMPLETE' });
      }
      return { steps };
    });
  }
  if (imageNextToText) {
    await runCheck(imageNextToTextCheck, () => imageNextToTextScenario({ jira, fresh, freshPlatform, rule, integrationId,
      requesterId: freshConfig.serviceAgentId, prefix, png, mediaGates: profile.mediaGates, manual, findLink: findMediaLink, record,
      recordLink: link => { scenarioLinks.push(link); persist(); }, trackJob: job => { report.jobs.push(job); persist(); },
      api, adfToText, checkAbort, pause: () => sleep(Math.min(1000, Math.max(1, deadline - Date.now()))), resyncWholeRule, editNextToImage,
      save: detail => { report.checks[imageNextToTextCheck] = { status: 'running', ...detail }; persist(); } }));
  }

} catch (e) { report.error = safeError(e); }
finally {
  // A submission without an acknowledged job, or a pending job, may still create a target.
  let safeToDelete = !unresolvedSubmission && !unresolvedCreate && !interrupted && Date.now() < deadline;
  for (const job of report.jobs) {
    if (!['COMPLETED', 'FAILED'].includes(job.status)) {
      try { job.status = (await api('GET', `/queue/jobs/${encodeURIComponent(job.id)}`, undefined, true)).job?.status || 'UNKNOWN'; } catch { job.status = 'UNKNOWN'; }
      if (!['COMPLETED', 'FAILED'].includes(job.status)) safeToDelete = false;
    }
  }
  if (jiraKey && !freshId && integrationId) {
    try { const link = await findLink(jiraKey, true); if (link?.freshTicketId) { freshId = link.freshTicketId; linkId = link.id; report.linkId = linkId; record('fresh', freshId); } } catch { safeToDelete = false; }
    if (!freshId && report.jobs.some(job => job.status === 'FAILED')) safeToDelete = false;
  }
  if (keep) report.cleanup.status = 'kept by request';
  else if (!safeToDelete) report.cleanup.status = 'deferred: timeout, interruption, or an unresolved create or sync outcome; inspect the run prefix and creation intents';
  else {
    for (const id of [...report.artifacts.fresh].reverse()) {
      // eslint-disable-next-line no-unsafe-finally -- thrown inside a local try/catch, never escapes the finally
      try { const ticket = await fresh.getTicket(id); if (!String(ticket.subject || '').includes(prefix)) throw new Error('Artifact prefix mismatch'); await fresh.client.delete(`/api/v2/tickets/${encodeURIComponent(id)}`); report.cleanup[`fresh:${id}`] = 'deleted'; }
      catch (e) { report.cleanup[`fresh:${id}`] = { status: 'failed', error: safeError(e) }; } persist();
    }
    for (const key of [...report.artifacts.jira].reverse()) {
      // eslint-disable-next-line no-unsafe-finally -- thrown inside a local try/catch, never escapes the finally
      try { const issue = await jira.getIssue(key); if (!String(issue.fields?.summary || '').includes(prefix)) throw new Error('Artifact prefix mismatch'); await jira.client.delete(`/rest/api/3/issue/${encodeURIComponent(key)}`); report.cleanup[`jira:${key}`] = 'deleted'; }
      catch (e) { report.cleanup[`jira:${key}`] = { status: 'failed', error: safeError(e) }; } persist();
    }
    if (linkId && report.cleanup[`jira:${jiraKey}`] === 'deleted' && report.cleanup[`fresh:${freshId}`] === 'deleted') {
      report.cleanup.link = await deleteLink(linkId);
      persist();
    }
    await deleteScenarioLinks(scenarioLinks, report.cleanup, deleteLink);
    persist();
  }
  report.interrupted = interrupted; report.finishedAt = new Date().toISOString(); persist();
  const requiredChecks = selectedChecks.filter(name => name !== 'fresh_inline_metadata_download' && !optionalFieldChecks.includes(name) && (commentConnections || name !== 'bot_comments_and_private_notes'));
  if (sandbox) {
    report.requiredChecks = requiredChecks;
    report.requiredChecksPassed = requiredChecks.every(name => report.checks[name]?.status === 'passed');
    persist();
    if (!report.requiredChecksPassed) process.exitCode = 1;
  }
  process.removeListener('SIGINT', onSignal); process.removeListener('SIGTERM', onSignal);
  console.log(`Report: ${path.relative(root, outputPath)}`);
  if (report.error || interrupted || report.checks.fixture_and_link?.status !== 'passed' || Object.values(report.checks).some(c => c.status === 'failed') || Object.values(report.cleanup).some(c => c?.status === 'failed') || (!keep && !safeToDelete)) process.exitCode = 1;
}
