import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { AppDatabase, QUEUE_PRIORITY, pollJobKey } from '../dist/db/database.js';
import { buildFreshBaseline, buildJiraBaseline, mappingSignatures } from '../dist/services/sync/linkSnapshots.js';
import { descriptionToAdf } from '../dist/services/jira/adfHelper.js';

/**
 * The synthetic databases of the performance benchmark (docs/performance.md describes the data set). Rows are written with
 * plain SQL into a schema the server created, because saving a million pairs one by one through AppDatabase would take
 * hours; the link metadata comes from the real baseline builders, so its shape and size follow the code. Everything but the
 * dates is derived from the row number: two runs create the same rows. ANALYZE is never run, because the server never does.
 */

export const RULE_IDS = Array.from({ length: 10 }, (_, i) => `rule-${i + 1}`);
/** Owns half of all links; the other nine rules share the rest evenly. */
export const BIG_RULE = RULE_IDS[0];
/** Hosts are `.invalid`: nothing in the benchmark may reach a provider. */
export const CONNECTIONS = { jira: 'jira-1', fresh: 'fresh-1' };

const DAY_MS = 86_400_000;
const FIRST_TICKET = 100_000;
const DIRECTIONS = ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'];
/** Finished jobs stay for 24 hours; the cap is a chosen 3.5 jobs a second, about 100 pairs a minute in both directions. */
const MAX_COMPLETED_JOBS = 300_000;

const digest = text => crypto.hash('sha256', text, 'hex');
const uuid = text => digest(text).slice(0, 32).replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
/** A number in [0, 1) that depends on the text only. */
const fraction = text => parseInt(digest(text).slice(0, 8), 16) / 2 ** 32;
/** The text format of CURRENT_TIMESTAMP. */
const sqliteTime = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const ruleIndex = i => i % 2 === 0 ? 0 : 1 + ((i - 1) / 2) % 9;

/** The identities of link `i` (0 is the oldest pair); odd and even links interleave the rules as real creation does. */
export function linkAt(i) {
  const rule = ruleIndex(i);
  return { linkId: uuid(`link-${i}`), integrationId: RULE_IDS[rule], jiraKey: `OPS${rule + 1}-${i + 1}`, freshTicketId: FIRST_TICKET + i };
}

// The rule repeats every 18 links (ruleIndex), so the steps below share no factor with 18: every rule gets its share.
/** About one pair in a thousand each: a record is missing, the pair needs a review, a Jira field is still to be written. */
const flagOf = i => ({ 500: 'missing', 250: 'review', 750: 'pending' })[i % 997];
/** About every 2,000th pair has a comment delivery that never finished. */
const hasStuckDelivery = i => i % 1999 === 100;

function rule(index) {
  return {
    id: RULE_IDS[index], name: `Bench rule ${index + 1}`, enabled: true, jiraConnectionId: CONNECTIONS.jira, freshConnectionId: CONNECTIONS.fresh,
    jiraProjectKey: `OPS${index + 1}`, jiraIssueType: 'Task', freshTicketType: 'Incident', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS',
    statusMappings: [['To Do', 2], ['In Progress', 3], ['Waiting', 6], ['Resolved', 4], ['Done', 5]].map(([jiraStatus, freshStatus]) => ({ jiraStatus, freshStatus })),
    priorityMappings: [['Low', 1], ['Medium', 2], ['High', 3], ['Highest', 4]].map(([jiraPriority, freshPriority]) => ({ jiraPriority, freshPriority })),
    userSync: { autoMapByEmail: true, userMappings: Array.from({ length: 20 }, (_, n) => ({ jiraAccountId: `557058:bench-${n}`, freshUserId: 7000 + n })) },
    fieldMappings: [['customfield_10010', 'category'], ['customfield_10011', 'sub_category'], ['customfield_10012', 'cf_location'], ['customfield_10013', 'cf_asset']]
      .map(([jiraField, freshField]) => ({ jiraField, freshField, direction: 'BIDIRECTIONAL' })),
    issueLinking: { syncRemoteLinks: true }, subtaskSync: { enabled: false },
    syncComments: true, syncInternalNotes: true, syncAttachments: true, syncInlineImages: true, createdAt: '', updatedAt: ''
  };
}

/** Descriptions of 300, 1,200 and 5,000 characters in the ratio 6:3:1; a link stores the text of both sides. */
function descriptionOf(variant) {
  const length = variant % 10 < 6 ? 300 : variant % 10 < 9 ? 1200 : 5000;
  const sentence = `Synthetic request ${variant}: the user reports that the application does not answer after the last update. `;
  return `<p>${sentence.repeat(Math.ceil(length / sentence.length)).slice(0, length)}</p>`;
}

/** One stored link baseline: 200 variants are shared by all links, since no query depends on the text being unique. */
function linkTemplate(variant, closed, bigRule) {
  const description = descriptionOf(variant);
  const updated = '2026-06-01T08:00:00.000Z';
  const [category, subCategory, location, asset] = ['Hardware', 'Laptop', 'Building 4, floor 2', `LT-${1000 + variant}`];
  const jira = buildJiraBaseline({ id: '1', key: 'OPS1-1', fields: {
    summary: `Synthetic request number ${variant} from the service desk`, description: descriptionToAdf(description),
    status: closed ? { name: 'Done', statusCategory: { key: 'done' } } : { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
    priority: { name: 'Medium' }, assignee: { accountId: `557058:bench-${variant % 20}` }, updated,
    customfield_10010: { value: category }, customfield_10011: { value: subCategory }, customfield_10012: location, customfield_10013: asset
  } }, bigRule);
  const fresh = buildFreshBaseline({
    id: 1, subject: `Synthetic request number ${variant} from the service desk`, description, status: closed ? 5 : 3, priority: 2,
    responder_id: 7000 + variant % 20, updated_at: updated, category, sub_category: subCategory, custom_fields: { cf_location: location, cf_asset: asset }
  }, bigRule);
  return {
    jiraChecksum: jira.checksum, freshChecksum: fresh.checksum,
    metadata: { jiraSnapshot: jira.snapshot, freshSnapshot: fresh.snapshot,
      jiraMappingSignatures: mappingSignatures(bigRule, 'JIRA_TO_FRESH'), freshMappingSignatures: mappingSignatures(bigRule, 'FRESH_TO_JIRA') }
  };
}

function withFlag(metadata, flag, since) {
  if (flag === 'missing') return { ...metadata, missingRemote: { since, error: 'HTTP 404 Not Found' } };
  if (flag === 'review') return { ...metadata, creationRecoveryNeedsReview: true };
  return { ...metadata, pendingJiraFields: ['customfield_10010'] };
}

/** Errors of failed jobs; `#` becomes the record, which the Inbox replaces when it groups them by cause. */
const FAILURES = [
  'HTTP 500 from Freshservice: Internal Server Error', 'HTTP 502 Bad Gateway', 'HTTP 404: issue # does not exist or you do not have permission to see it',
  'HTTP 400 from Freshservice: category: It should be one of these values: Hardware, Software', 'HTTP 403: you cannot edit #', 'timeout of 30000ms exceeded',
  'HTTP 400: customfield_10010: Specify a valid value', 'Interrupted job exhausted its retry budget'
];

function seedLinks(raw, links, now) {
  const bigRule = rule(0);
  const variants = Array.from({ length: 200 }, (_, v) => [false, true].map(closed => {
    const template = linkTemplate(v, closed, bigRule);
    return { ...template, json: JSON.stringify(template.metadata) };
  }));
  const link = raw.prepare(`INSERT INTO sync_links (id, integration_id, jira_connection_id, fresh_connection_id, jira_issue_id, jira_issue_key,
    fresh_ticket_id, jira_checksum, fresh_checksum, last_synced_at, metadata) VALUES (?, ?, 'jira-1', 'fresh-1', ?, ?, ?, ?, ?, ?, ?)`);
  const comment = raw.prepare(`INSERT INTO synced_comments (sync_link_id, jira_comment_id, fresh_note_id, content_hash, target_private, source, created_at)
    VALUES (?, ?, ?, ?, 0, ?, ?)`);
  const attachment = raw.prepare(`INSERT INTO synced_attachments (sync_link_id, jira_attachment_id, fresh_attachment_id, file_name, file_size, file_hash, created_at)
    VALUES (?, ?, ?, 'screenshot.png', 48213, ?, ?)`);
  const effect = raw.prepare(`INSERT INTO side_effect_intents (intent_key, kind, integration_id, sync_link_id, source_id, marker, created_at)
    VALUES (?, 'COMMENT_JIRA_TO_FRESH', ?, ?, ?, ?, ?)`);
  const intent = raw.prepare(`INSERT INTO creation_intents (direction, source_connection_id, source_id, integration_id, marker, remote_result, source_snapshot, created_at)
    VALUES ('JIRA_TO_FRESH', 'jira-1', ?, ?, ?, ?, ?, ?)`);
  for (let i = 0; i < links; i++) {
    const { linkId, integrationId, jiraKey, freshTicketId } = linkAt(i);
    // Two years of pairs. The last change does not follow the creation order; the newest fifth is still open.
    const created = now - (links - i) / links * 730 * DAY_MS;
    const at = sqliteTime(created + fraction(`synced-${i}`) * (now - created));
    const closed = i < links * 0.8;
    const template = variants[Math.floor(i / 2) % variants.length][closed ? 1 : 0];
    const flag = flagOf(i);
    link.run(linkId, integrationId, String(500_000 + i), jiraKey, freshTicketId, template.jiraChecksum, template.freshChecksum, at,
      flag ? JSON.stringify(withFlag(template.metadata, flag, new Date(now - DAY_MS).toISOString())) : template.json);
    for (let c = 0; c < 3; c++) comment.run(linkId, String(9_000_000 + i * 3 + c), 40_000_000 + i * 3 + c, template.jiraChecksum, c % 2 ? 'FRESH' : 'JIRA', at);
    if (i % 4 < 2) attachment.run(linkId, String(3_000_000 + i), 60_000_000 + i, template.freshChecksum, at);
    if (hasStuckDelivery(i)) effect.run(`bench-effect-${i}`, integrationId, linkId, String(9_000_000 + i), uuid(`effect-${i}`), sqliteTime(now - DAY_MS));
    // A finished creation is kept for 30 days: those of the newest pairs are still there.
    if (now - created < 30 * DAY_MS) intent.run(jiraKey, integrationId, uuid(`intent-${i}`), JSON.stringify({ id: freshTicketId }), template.json.slice(0, 500), sqliteTime(created));
  }
  // Creations whose outcome is unknown: Inbox items without a pair.
  for (let n = 0; n < 5; n++) intent.run(`OPS1-${links + 1 + n}`, BIG_RULE, uuid(`open-intent-${n}`), null, null, sqliteTime(now - DAY_MS));
}

/** Two runs per link over the last 30 days, every other one with a second entry: three entries per link. */
function seedLogs(raw, links, now) {
  const log = raw.prepare(`INSERT INTO sync_logs (id, integration_id, jira_key, fresh_id, trigger_source, action, status, message, payload, error, created_at,
    run_id, attempt, direction, rule_version) VALUES (?, ?, ?, ?, 'POLLING', ?, ?, ?, ?, ?, ?, ?, 1, ?, 1)`);
  const runs = links * 2;
  for (let r = 0; r < runs; r++) {
    const { integrationId, jiraKey, freshTicketId } = linkAt(Math.floor(fraction(`log-link-${r}`) * links));
    const at = sqliteTime(now - (runs - r) / runs * 30 * DAY_MS);
    const direction = DIRECTIONS[r % 2];
    const share = r % 50;
    const status = share === 0 ? 'FAILED' : share < 5 ? 'SKIPPED' : 'SUCCESS';
    const [action, target] = r % 2 ? ['UPDATE_ISSUE', `Jira issue ${jiraKey}`] : ['UPDATE_TICKET', `Freshworks ticket #${freshTicketId}`];
    const runId = uuid(`run-${r}`);
    log.run(uuid(`log-${r}`), integrationId, jiraKey, freshTicketId, action, status, `Updated ${target}: status, priority and category were changed`,
      '{"fields":["status","priority","category"]}', status === 'FAILED' ? FAILURES[r % FAILURES.length].replace('#', jiraKey) : null, at, runId, direction);
    if (Math.floor(r / 2) % 2) {
      log.run(uuid(`log-comments-${r}`), integrationId, jiraKey, freshTicketId, 'SYNC_COMMENTS', 'SUCCESS', `Synced 1 comment between ${jiraKey} and #${freshTicketId}`,
        null, null, at, runId, direction);
    }
  }
}

/** The queue of a normal hour: finished jobs of the last day, failed ones of the last 30 days and 205 waiting ones. */
function seedJobs(raw, links, now) {
  const job = raw.prepare(`INSERT INTO queue_jobs (id, type, payload, status, attempts, max_attempts, last_error, scheduled_at, created_at, updated_at,
    dedup_key, priority, integration_id) VALUES (?, ?, ?, ?, ?, 5, ?, ?, ?, ?, ?, ?, ?)`);
  const add = (name, i, direction, { status, type = 'POLL_SYNC', attempts, error = null, at, priority }) => {
    const { integrationId, jiraKey, freshTicketId } = linkAt(i);
    const record = direction === 'JIRA_TO_FRESH' ? { jiraKey } : { freshTicketId };
    job.run(uuid(name), type, JSON.stringify({ integrationId, direction, ...record }), status, attempts, error, new Date(at).toISOString(), sqliteTime(at), sqliteTime(at),
      type === 'POLL_SYNC' ? pollJobKey(integrationId, direction, jiraKey === record.jiraKey ? jiraKey : freshTicketId) : null, priority, integrationId);
  };
  const active = Math.max(1, Math.floor(links / 5));
  const completed = Math.min(links * 20, MAX_COMPLETED_JOBS);
  for (let n = 0; n < completed; n++) {
    add(`done-${n}`, links - 1 - n % active, DIRECTIONS[Math.floor(n / active) % 2],
      { status: 'COMPLETED', attempts: 1, at: now - (completed - n) / completed * DAY_MS, priority: QUEUE_PRIORITY.SWEEP });
  }
  const failed = Math.ceil(links / 100);
  for (let n = 0; n < failed; n++) {
    const i = (n * 97 + 50) % links;
    add(`failed-${n}`, i, DIRECTIONS[Math.floor(n / 2) % 2], { status: 'FAILED', attempts: 5, error: FAILURES[Math.floor(n / 4) % FAILURES.length].replace('#', linkAt(i).jiraKey),
      at: now - (failed - n) / failed * 30 * DAY_MS, priority: QUEUE_PRIORITY.DISCOVERY });
  }
  for (let n = 0; n < 200; n++) add(`waiting-${n}`, links - 1 - n % active, DIRECTIONS[Math.floor(n / active) % 2], { status: 'PENDING', attempts: 0, at: now - n * 100, priority: QUEUE_PRIORITY.DISCOVERY });
  for (let n = 0; n < 5; n++) add(`manual-${n}`, n, 'JIRA_TO_FRESH', { status: 'PENDING', type: 'MANUAL_SYNC', attempts: 0, at: now, priority: QUEUE_PRIORITY.MANUAL });
}

/** The backlog a sweep of every pair leaves: one waiting job per pair and direction, queued as the poller queues them. */
function seedBacklog(file, links) {
  const db = new AppDatabase(file);
  try {
    const byRule = new Map(RULE_IDS.map(id => [id, []]));
    // Pairs with a missing record are not swept.
    for (let i = 0; i < links; i++) if (flagOf(i) !== 'missing') byRule.get(RULE_IDS[ruleIndex(i)]).push(i);
    for (const [ruleId, owned] of byRule) for (const direction of DIRECTIONS) for (let offset = 0; offset < owned.length; offset += 250) {
      db.enqueuePollingEntities(ruleId, direction, owned.slice(offset, offset + 250).map(i => linkAt(i)[direction === 'JIRA_TO_FRESH' ? 'jiraKey' : 'freshTicketId']),
        { priority: QUEUE_PRIORITY.SWEEP });
    }
  } finally {
    db.close();
  }
}

/** The files of a size, whether they exist or not. */
export function databasePaths(dir, links) {
  return { steady: path.join(dir, `links-${links}-steady.db`), backlog: path.join(dir, `links-${links}-backlog.db`) };
}

/** Whether both files exist and are recent enough to reuse: the queries for the last 24 hours follow the clock, the rows do not. */
export function canReuse(files) {
  if (!fs.existsSync(files.steady) || !fs.existsSync(files.backlog)) return false;
  const db = new Database(files.steady, { readonly: true });
  try {
    const { at } = db.prepare('SELECT MAX(last_completed_at) AS at FROM polling_state').get();
    return Date.now() - Date.parse(at) < DAY_MS / 2;
  } finally {
    db.close();
  }
}

/** Removes a database with its write-ahead log. */
export function removeDatabase(file) {
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
}

/** Creates the `steady` and the `backlog` database of a size, replacing older files; returns their paths. */
export function seedDatabases(dir, links) {
  const files = databasePaths(dir, links);
  fs.mkdirSync(dir, { recursive: true });
  removeDatabase(files.steady);
  removeDatabase(files.backlog);
  const now = Date.now();
  const at = new Date(now).toISOString();
  const db = new AppDatabase(files.steady);
  try {
    db.saveConnection({ id: CONNECTIONS.jira, type: 'jira', name: 'Bench Jira', createdAt: at, updatedAt: at,
      config: { baseUrl: 'https://bench-jira.invalid', email: 'bench@example.invalid', apiToken: 'bench', serviceAccountId: 'bench-bot' } });
    db.saveConnection({ id: CONNECTIONS.fresh, type: 'fresh', name: 'Bench Freshservice', createdAt: at, updatedAt: at,
      config: { platform: 'freshservice', domain: 'bench-fresh.invalid', apiKey: 'bench', serviceAgentId: 77 } });
    RULE_IDS.forEach((id, index) => {
      db.saveIntegration(rule(index));
      for (const direction of DIRECTIONS) {
        db.getOrCreatePollingState(id, direction, at);
        db.completePollingCycle(id, direction, at, at, new Date(now + 120_000).toISOString(), true, true);
      }
    });
  } finally {
    db.close();
  }
  const raw = new Database(files.steady);
  try {
    // Only for the bulk load: AppDatabase switches the file back to WAL when it opens it.
    for (const pragma of ['journal_mode = OFF', 'synchronous = OFF', 'foreign_keys = OFF', 'cache_size = -1000000']) raw.pragma(pragma);
    raw.transaction(() => {
      seedLinks(raw, links, now);
      seedLogs(raw, links, now);
      seedJobs(raw, links, now);
    })();
  } finally {
    raw.close();
  }
  // Renamed when it is complete: with both files there, an interrupted seed is never reused.
  const unfinished = `${files.backlog}.unfinished`;
  removeDatabase(unfinished);
  fs.copyFileSync(files.steady, unfinished, fs.constants.COPYFILE_FICLONE);
  seedBacklog(unfinished, links);
  fs.renameSync(unfinished, files.backlog);
  return files;
}
