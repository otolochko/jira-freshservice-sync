import type { AppDatabase } from '../../db/database.js';
import type { MigrationTask } from '../../types/index.js';
import { csvCell } from '../http/csv.js';
import { recordRefResolver } from '../sync/logRunUrls.js';

const EXPORT_PAGE = 1000;
const COLUMNS = ['record', 'status', 'reason', 'finishedAt', 'recordUrl'] as const;

/**
 * Body of GET /api/migration/tasks/:id/export as chunks: every record of a migration in processing order, also those not
 * synced yet (PENDING). Read page by page, yielding the event loop in between, so a large list is never held in memory.
 */
export async function* exportMigrationItems(db: AppDatabase, task: MigrationTask): AsyncGenerator<string> {
  const { refs } = recordRefResolver(db);
  yield `\uFEFF${COLUMNS.join(',')}\r\n`;
  for (let after = 0; ;) {
    const items = db.listMigrationItems(task.id, { limit: EXPORT_PAGE, after });
    yield items.map(item => {
      const url = task.direction === 'JIRA_TO_FRESH' ? refs(task.integrationId, item.itemKey).jiraUrl : refs(task.integrationId, null, Number(item.itemKey.slice(1))).freshUrl;
      return [item.itemKey, item.status, item.reason, item.timestamp, url].map(csvCell).join(',') + '\r\n';
    }).join('');
    if (items.length < EXPORT_PAGE) return;
    after = items[items.length - 1].id;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}
