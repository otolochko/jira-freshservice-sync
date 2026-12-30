// The diagnostic summary (JFSHD-181): a short text about one failed run, queue job or Inbox item that an operator can
// hand to support. It is built from an allowlist, never by cleaning text: a line holds a word of this file, a number, a
// UTC time, a version or a random alias. `Safe` marks those values, so the compiler refuses a stored string (an error, a
// name, a URL, a record key) as a line.
import { errorCategoryOf } from '../services/queue/errorCategory.js';
import type {
  InboxIntent, InboxJob, InboxLink, InboxMetadataItem, InboxPollingItem, InboxRuleItem, InboxSystemItem, LinkPendingItem,
  LinkState, MetadataCatalogue, QueueJob, QueueListJob, SyncLog, SyncLogRun, SyncLogStatus
} from './dto.js';
import { errorHint } from './errorHints.js';
import { timestampDate } from './parts/format.js';

declare const safe: unique symbol;
/** Text that is safe to hand out. Only the helpers below make one. */
type Safe = string & { readonly [safe]: true };
type Line = readonly [label: string, value: Safe];

/** What a summary can be about, with the row the dashboard shows for it. */
export interface DiagnosticItems {
  run: SyncLogRun;
  job: InboxJob | QueueListJob;
  system: InboxSystemItem;
  rule: InboxRuleItem;
  metadata: InboxMetadataItem;
  polling: InboxPollingItem;
  intent: InboxIntent;
  link: InboxLink;
}

export type AliasKind = 'rule' | 'run' | 'issue' | 'ticket';
export type Aliases = (kind: AliasKind, scope: string, id: string | number | null | undefined) => Safe;

export interface SummaryContext {
  version: string | undefined;
  build: string | null | undefined;
  now: Date;
  /** When the Inbox was read; service and rule items have no time of their own. */
  inboxCheckedAt: string | undefined;
  alias: Aliases;
  /** The site a record belongs to: the same key on two sites is two records. */
  recordScope(integrationId: string | null | undefined, side: 'jira' | 'fresh'): string;
}

/** A literal of this file. Refuses `string` and a template with a value in it: as keys, those are optional in a Record. */
const word = <T extends string>(text: Record<never, never> extends Record<T, true> ? never : T): Safe => text as string as Safe;
const NOT_RECORDED = word('not recorded');

const DIRECTIONS: Record<NonNullable<SyncLog['direction']>, true> = { JIRA_TO_FRESH: true, FRESH_TO_JIRA: true };
const OPERATIONS: Record<SyncLog['action'] | QueueJob['type'], true> = {
  CREATE_ISSUE: true, CREATE_TICKET: true, UPDATE_ISSUE: true, UPDATE_TICKET: true, SYNC_COMMENTS: true, SYNC_ATTACHMENTS: true,
  SYNC_SUBTASK: true, RECONCILE: true, LINK: true, UNLINK: true, POLL_SYNC: true, MANUAL_SYNC: true, RESYNC_LINK: true, REMOTE_DELETION: true
};
const STATES: Record<SyncLogStatus | QueueJob['status'] | LinkState | InboxSystemItem['kind'], true> = {
  SUCCESS: true, FAILED: true, SKIPPED: true, PENDING: true, PROCESSING: true, COMPLETED: true,
  NEEDS_REVIEW: true, MISSING_REMOTE: true, RECOVERY_PENDING: true, CLOSED: true, ACTIVE: true,
  ENCRYPTION_KEY_MISSING: true, ALERTS_UNREADABLE: true, BACKUP_FAILED: true, BACKUP_OVERDUE: true, QUEUE_STALE: true
};
const PENDING_WORK: Record<LinkPendingItem['kind'], true> = {
  NEEDS_REVIEW: true, CREATION_RECOVERY: true, POST_CREATE: true, JIRA_TRANSITION: true, JIRA_DESCRIPTION: true,
  MARKER_CLEANUP: true, JIRA_FIELDS: true, SIDE_EFFECT: true
};
const CATALOGUES: Record<MetadataCatalogue, true> = {
  jiraProject: true, jiraStatuses: true, jiraFields: true, jiraOptions: true, jiraPriorities: true, jiraUsers: true,
  freshFields: true, freshAgents: true, freshGroups: true, freshDepartments: true, freshCompanies: true, freshWorkspaces: true
};

/** A stored word, only when the table lists it. */
function known(table: Record<string, true>, value: unknown): Safe {
  if (value === null || value === undefined || value === '') return NOT_RECORDED;
  return typeof value === 'string' && Object.hasOwn(table, value) ? value as Safe : word('not recognized');
}

/** The listed words of a list, each once. */
function knownList(table: Record<string, true>, values: readonly unknown[]): Safe {
  return [...new Set(values.map(value => known(table, value)))].join(', ') as Safe || NOT_RECORDED;
}

function count(value: unknown): Safe {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? String(value) as Safe : NOT_RECORDED;
}

/** SQLite or ISO text only: `new Date()` also reads `SD-4521`, as the year 4521. */
const TIMESTAMP = /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?$/;
function utc(value: string | null | undefined): Safe {
  const date = typeof value === 'string' && TIMESTAMP.test(value) ? timestampDate(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() as Safe : NOT_RECORDED;
}

/** `2.1.0`, `v2.1.0-rc.1`, `v2.1.0-35-g6ecb598-dirty` or a bare commit; APP_BUILD can hold any text. */
const VERSION = /^(?:v?\d{1,5}\.\d{1,5}\.\d{1,5}(?:-(?:alpha|beta|rc)(?:\.?\d{1,5})?)?(?:-\d{1,6}-g[0-9a-f]{7,40})?|[0-9a-f]{7,40})(?:-dirty)?$/;
function version(value: string | null | undefined): Safe {
  return typeof value === 'string' && VERSION.test(value) ? value as Safe : NOT_RECORDED;
}

/**
 * Names for rules, runs and records in the summaries of one page load: the same record gets the same name, so two
 * summaries can be compared. A name is random, not a hash: record keys are few enough to try them all against one.
 */
export function createAliases(): Aliases {
  const names = new Map<string, Safe>();
  const used = new Set<string>();
  // No digits, so an alias is never read as a real ticket id, and no vowels, so it is never a word.
  const letters = 'bcdfghjkmnpqrstvwxz';
  return (kind, scope, id) => {
    if (id === null || id === undefined || id === '') return NOT_RECORDED;
    const key = JSON.stringify([kind, scope, String(id)]);
    let name = names.get(key);
    while (!name) {
      const candidate = kind + '-' + Array.from({ length: 5 }, () => letters[Math.floor(Math.random() * letters.length)]).join('');
      if (used.has(candidate)) continue;
      used.add(candidate);
      name = candidate as Safe;
      names.set(key, name);
    }
    return name;
  };
}

/**
 * The category and hint of a stored error, never the error itself. The hint is fixed wording that repeats no provider
 * text (Project Pitfalls §29); it gets no rule or connection, whose settings would change its wording.
 */
function errorLines(text: string | null | undefined, side?: 'jira' | 'fresh'): Line[] {
  const hint = errorHint(text, { side });
  return [['Error category', errorCategoryOf(text) as Safe], ...(hint ? [['Hint', hint.text as Safe] as const] : [])];
}

function recordLines(ctx: SummaryContext, integrationId: string | null | undefined, jiraKey: string | null | undefined, ticketId: string | number | null | undefined): Line[] {
  return [
    ['Jira issue', ctx.alias('issue', ctx.recordScope(integrationId, 'jira'), jiraKey)],
    ['Freshworks ticket', ctx.alias('ticket', ctx.recordScope(integrationId, 'fresh'), ticketId)]
  ];
}

const ruleLine = (ctx: SummaryContext, id: string | null | undefined): Line => ['Rule', ctx.alias('rule', '', id)];

const SUMMARIES: { [K in keyof DiagnosticItems]: (item: DiagnosticItems[K], ctx: SummaryContext) => Line[] } = {
  run: (run, ctx) => [
    ['About', word('failed sync run')],
    ['Failed at (UTC)', utc(run.endedAt)],
    ['Direction', known(DIRECTIONS, run.direction)],
    ['Operation', known(OPERATIONS, run.action)],
    ['State', known(STATES, run.status)],
    ['Attempts', count(run.attempts)],
    ...errorLines(run.error || run.message),
    ruleLine(ctx, run.integrationId),
    ['Run', ctx.alias('run', '', run.runId)],
    ...recordLines(ctx, run.integrationId, run.jiraKey, run.freshId)
  ],
  // A job's id is the id of its run, so both get the same alias.
  job: (job, ctx) => [
    ['About', word('queue job')],
    ['Updated at (UTC)', utc(job.updatedAt)],
    ['Direction', known(DIRECTIONS, job.direction)],
    ['Operation', known(OPERATIONS, job.type)],
    // The Inbox lists FAILED jobs only and sends no status.
    ['State', 'status' in job ? known(STATES, job.status) : word('FAILED')],
    ['Attempts', count(job.attempts)],
    ...errorLines(job.lastError),
    ruleLine(ctx, job.integrationId),
    ['Run', ctx.alias('run', '', job.id)],
    ...recordLines(ctx, job.integrationId, job.jiraKey, job.freshTicketId)
  ],
  system: (item, ctx) => [
    ['About', word('service problem')],
    ['Checked at (UTC)', utc(ctx.inboxCheckedAt)],
    ['State', known(STATES, item.kind)]
  ],
  rule: (item, ctx) => [
    ['About', word('rule that cannot sync')],
    ['Checked at (UTC)', utc(ctx.inboxCheckedAt)],
    ['State', item.invalid ? word('CONFIGURATION_UNREADABLE') : item.missing?.length === 1
      ? (item.missing[0] === 'jira' ? word('NO_JIRA_CONNECTION') : word('NO_FRESHWORKS_CONNECTION')) : word('NO_CONNECTIONS')],
    ruleLine(ctx, item.integrationId)
  ],
  metadata: (item, ctx) => [
    ['About', word('rule settings to review')],
    ['Checked at (UTC)', utc(item.checkedAt)],
    ['Findings', count(item.findings?.length)],
    ['Lists', knownList(CATALOGUES, (item.findings || []).map(finding => finding.catalogue))],
    ruleLine(ctx, item.integrationId)
  ],
  polling: (item, ctx) => [
    ['About', word('polling')],
    ['Last completed at (UTC)', utc(item.lastCompletedAt)],
    ['Direction', known(DIRECTIONS, item.direction)],
    ['State', item.lastError ? word('FAILED') : word('OVERDUE')],
    ...(item.lastError ? errorLines(item.lastError, item.direction === 'FRESH_TO_JIRA' ? 'fresh' : 'jira') : []),
    ruleLine(ctx, item.integrationId)
  ],
  intent: (item, ctx) => [
    ['About', word('uncertain creation')],
    ['Started at (UTC)', utc(item.createdAt)],
    ['Direction', known(DIRECTIONS, item.direction)],
    ['Operation', item.direction === 'JIRA_TO_FRESH' ? word('CREATE_TICKET') : word('CREATE_ISSUE')],
    ['State', word('ANSWER_LOST')],
    ['Failed jobs', count(item.failedJobs)],
    ruleLine(ctx, item.integrationId),
    item.direction === 'JIRA_TO_FRESH'
      ? ['Jira issue', ctx.alias('issue', ctx.recordScope(item.integrationId, 'jira'), item.sourceId)]
      : ['Freshworks ticket', ctx.alias('ticket', ctx.recordScope(item.integrationId, 'fresh'), item.sourceId)]
  ],
  link: (item, ctx) => [
    ['About', word('synced pair')],
    ['Last synced at (UTC)', utc(item.lastSyncedAt)],
    ['State', known(STATES, item.state)],
    ...(item.pending?.length ? [['Unfinished work', knownList(PENDING_WORK, item.pending.map(work => work.kind))] as const] : []),
    ...(item.missingRemote ? [['Missing since (UTC)', utc(item.missingRemote.since)] as const, ...errorLines(item.missingRemote.error)] : []),
    ['Failed jobs', count(item.failedJobs)],
    ruleLine(ctx, item.integrationId),
    ...recordLines(ctx, item.integrationId, item.jiraIssueKey, item.freshTicketId)
  ]
};

/** The text the dialog shows and copies. */
export function diagnosticSummary<K extends keyof DiagnosticItems>(kind: K, item: DiagnosticItems[K], ctx: SummaryContext): string {
  const lines: Line[] = [
    ['Version', version(ctx.version)],
    ['Build', version(ctx.build)],
    ['Created at (UTC)', ctx.now.toISOString() as Safe],
    ...SUMMARIES[kind](item, ctx)
  ];
  return [
    'Sync Hub diagnostic summary',
    ...lines.map(([label, value]) => label + ': ' + value),
    '',
    'Left out: names, addresses, record keys, error text and configuration.',
    'Names such as rule-xxxxx are random. They match between summaries copied before the page is reloaded.'
  ].join('\n');
}
