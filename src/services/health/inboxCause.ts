import { createHash } from 'node:crypto';
import type { ErrorCategory } from '../../types/index.js';
import { redactError, redactMarkers } from '../http/logSafety.js';
import { errorCategoryOf } from '../queue/errorClassifier.js';

/** What the Inbox groups a FAILED job by, besides its rule and direction. */
export interface JobCause {
  category: ErrorCategory;
  /** The redacted error with record-specific parts replaced; null when no error text was stored. */
  cause: string | null;
}

// The delay of a 429 (classifySyncError) differs per response.
const RETRY_DELAY = / Retrying in \d+s\.$/;
// A missing Jira transition (jiraTransitions.ts): the issue and where a multi-step path stopped differ per record; the
// target status is the cause.
const NO_TRANSITION = /^(No Jira transition to status .+?) for [A-Z][A-Z0-9_]*-\d+(?: \(stopped at ".*" after \d+ transitions?\))?$/;
// A record lock held for too long (RecordBusyError, handlerSteps.ts): the lock key names the record.
const RECORD_BUSY = /^(Sync already in progress for) \S+$/;
/**
 * Identifiers of one record, replaced in this order in any text. Field ids (`customfield_10050`, `cf_x`), status names,
 * host names and other numbers stay: they can tell two causes apart.
 */
const IDENTIFIERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>'],
  // The lookbehind starts a match only where a run of these characters starts: no quadratic backtracking on long words.
  [/(?<![\w.+-])[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '<email>'],
  [/\b[A-Z][A-Z0-9_]*-\d+\b/g, '<issue>'],
  [/#\d+\b/g, '#<id>'],
  [/\b(JIRA_TO_FRESH|FRESH_TO_JIRA) \d+\b/g, '$1 <id>']
];

/**
 * The category and cause of a stored job error (`queue_jobs.last_error`). The cause is the text the Inbox shows, redacted
 * like `lastError` and with markers, whitespace runs and the identifiers above replaced, so the same failure of different
 * records gives the same cause while different fields, statuses or messages never do. Text without a known template
 * keeps every word: only identical messages share a cause.
 */
export function jobCause(lastError: string | null | undefined): JobCause {
  const collapsed = typeof lastError === 'string' ? redactMarkers(redactError(lastError) ?? '').replace(/\s+/g, ' ') : '';
  const text = collapsed.trim();
  if (!text) return { category: 'UNKNOWN', cause: null };
  // Before the end is trimmed: a template whose detail is empty ends in ': ', which errorCategoryOf needs.
  const category = errorCategoryOf(collapsed.trimStart());
  let cause = (category === 'RATE_LIMIT' ? text.replace(RETRY_DELAY, '') : text)
    .replace(NO_TRANSITION, '$1')
    .replace(RECORD_BUSY, '$1 <record>');
  for (const [pattern, replacement] of IDENTIFIERS) cause = cause.replace(pattern, replacement);
  return { category, cause };
}

/**
 * Id of the Inbox group of a standalone FAILED job (24 hex characters): the same for the same rule, direction, category
 * and cause. A job without error text is a group of its own. Registered as the SQL function `inbox_job_group`.
 */
export function jobGroupId(jobId: string, integrationId: string | null, direction: string | null, lastError: string | null): string {
  const { category, cause } = jobCause(lastError);
  const key = cause === null ? ['job', jobId] : [integrationId, direction, category, cause];
  return createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 24);
}
