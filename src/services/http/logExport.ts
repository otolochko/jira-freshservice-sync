import type { AppDatabase, LogRunFilters } from '../../db/database.js';
import { recordRefResolver } from '../sync/logRunUrls.js';
import { csvCell } from './csv.js';

/** Runs one export contains at most; the JSON body then says `truncated: true`. */
export const LOG_EXPORT_MAX_RUNS = 10_000;
const EXPORT_PAGE = 200;

export const CSV_COLUMNS = ['runId', 'runStatus', 'attempt', 'createdAt', 'integrationId', 'integrationName', 'direction',
  'triggerSource', 'action', 'status', 'jiraKey', 'freshId', 'jiraUrl', 'freshUrl', 'message', 'error'] as const;

/**
 * Body of GET /api/logs/export as chunks. Pages through the search (200 runs at a time, yielding the event loop
 * between pages) so a large log is never held in memory. CSV: BOM, CRLF, one row per log entry; JSON: one object
 * written incrementally, `truncated` last.
 */
export async function* exportLogs(db: AppDatabase, format: 'csv' | 'json', filters: LogRunFilters, maxRuns = LOG_EXPORT_MAX_RUNS): AsyncGenerator<string> {
  const resolver = recordRefResolver(db);
  yield format === 'csv'
    ? `\uFEFF${CSV_COLUMNS.join(',')}\r\n`
    : `{"exportedAt":${JSON.stringify(new Date().toISOString())},"filters":${JSON.stringify(filters)},"runs":[`;
  let count = 0;
  let cursor: number | undefined;
  let truncated = false;
  for (;;) {
    const page = db.searchLogRuns({ limit: Math.min(EXPORT_PAGE, maxRuns - count), cursor, filters });
    for (const run of page.runs) {
      if (format === 'json') {
        yield `${count > 0 ? ',' : ''}${JSON.stringify(resolver.enrich(run))}`;
      } else {
        let rows = '';
        for (const entry of run.entries) {
          const refs = resolver.refs(entry.integrationId, entry.jiraKey, entry.freshId);
          rows += [run.runId, run.status, entry.attempt, entry.createdAt, entry.integrationId, refs.integrationName, entry.direction,
            entry.triggerSource, entry.action, entry.status, entry.jiraKey, entry.freshId, refs.jiraUrl, refs.freshUrl, entry.message, entry.error]
            .map(csvCell).join(',') + '\r\n';
        }
        yield rows;
      }
      count++;
    }
    if (page.nextCursor === null) break;
    if (count >= maxRuns) { truncated = true; break; }
    cursor = page.nextCursor;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  if (format === 'json') yield `],"truncated":${truncated}}`;
}
