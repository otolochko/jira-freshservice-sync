// The texts, sums and CSV of a bulk rule preview (JFSHD-157), as pure functions of the rows so far. The numbers never
// claim more than was previewed.
import { csvCell } from '../services/http/csv.js';
import type { BulkPreviewRecords, BulkPreviewRow, PreviewConflict } from './dto.js';

/** What a run was started with. The results are read against it, whatever the form says now. */
export interface BulkRun {
  direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';
  source: 'LINKED' | 'QUERY';
  /** The typed JQL or Freshworks filter; empty for the rule's own scope. */
  query: string;
  limit: number;
  /** The rule's config slug or name, for the file name. */
  ruleName: string;
}

/** The single preview's note on every linked record; shown once under the results instead of on each row. */
export const FULL_SYNC_NOTE = 'Shows a full sync. A normal poll writes only the fields whose source changed since the last sync.';

export type BulkTileId = 'create' | 'update' | 'noChange' | 'skipped' | 'conflicts' | 'errors';

/** The summary tiles and the rows each counts; a row can be in an action tile and in Conflicts or Errors. */
const TILES: Array<{ id: BulkTileId; label: string; match: (row: BulkPreviewRow) => boolean }> = [
  { id: 'create', label: 'Would create', match: row => row.action === 'CREATE' },
  { id: 'update', label: 'Would update', match: row => row.action === 'UPDATE' },
  { id: 'noChange', label: 'No change', match: row => row.action === 'NO_CHANGE' },
  { id: 'skipped', label: 'Skipped', match: row => row.action === 'SKIP' },
  { id: 'conflicts', label: 'Conflicts', match: row => row.conflict !== null },
  { id: 'errors', label: 'Errors', match: row => row.errors.length > 0 },
];

export function bulkTiles(rows: BulkPreviewRow[]): Array<{ id: BulkTileId; label: string; count: number }> {
  return TILES.map(({ id, label, match }) => ({ id, label, count: rows.filter(match).length }));
}

/** The rows of a tile; all of them without one. */
export function bulkRowsOf(rows: BulkPreviewRow[], tile: BulkTileId | ''): BulkPreviewRow[] {
  const match = TILES.find(item => item.id === tile)?.match;
  return match ? rows.filter(match) : rows;
}

/** Missing mappings with the number of records that have each, the most frequent first. */
export function bulkMissingMappings(rows: BulkPreviewRow[]): Array<{ key: string; field: string; value: string; effect: string; records: number }> {
  const found = new Map<string, { key: string; field: string; value: string; effect: string; records: number }>();
  for (const row of rows) {
    // A record counts once, also when a list names the same value twice.
    for (const [key, item] of new Map(row.missingMappings.map(m => [JSON.stringify([m.field, m.value, m.effect]), m]))) {
      const entry = found.get(key) ?? { key, ...item, records: 0 };
      entry.records++;
      found.set(key, entry);
    }
  }
  return [...found.values()].sort((a, b) => b.records - a.records);
}

/** Changed fields with the number of records that change each, the most frequent first. */
export function bulkFieldChanges(rows: BulkPreviewRow[]): Array<{ field: string; records: number }> {
  const found = new Map<string, number>();
  for (const row of rows) {
    for (const { field } of row.changes) found.set(field, (found.get(field) ?? 0) + 1);
  }
  return [...found].map(([field, records]) => ({ field, records })).sort((a, b) => b.records - a.records);
}

export function bulkConflictText(conflict: PreviewConflict | null, direction: BulkRun['direction']): string {
  if (!conflict) return '';
  const [source, target] = direction === 'JIRA_TO_FRESH' ? ['Jira', 'Freshworks'] : ['Freshworks', 'Jira'];
  return `${conflict.field} on the other side differs from its last synced value; ${conflict.policy} keeps ${conflict.keeps === 'SOURCE' ? source : target}`;
}

export function bulkReasons(row: BulkPreviewRow): string[] {
  return row.reasons.filter(reason => reason !== FULL_SYNC_NOTE);
}

const count = (n: number): string => n.toLocaleString('en-US');
const counted = (n: number, noun: string): string => `${count(n)} ${noun}${n === 1 ? '' : 's'}`;

/** Which part of the matching records the rows are. An ERROR row is a record that could not be previewed. */
export function bulkCoverage(list: BulkPreviewRecords, rows: BulkPreviewRow[], run: BulkRun): string {
  const selected = list.records.length;
  if (selected === 0) return list.complete ? 'No records to preview.' : 'The search returned no records, but it did not reach its end.';
  const failed = rows.filter(row => row.action === 'ERROR').length;
  const previewed = count(rows.length - failed);
  const without = failed ? ` ${count(failed)} could not be previewed.` : '';
  const about = run.source === 'QUERY' && run.direction === 'JIRA_TO_FRESH' ? 'about ' : '';
  const matching = list.complete ? count(selected)
    : list.total === null ? `at least ${count(selected)}` : about + count(Math.max(list.total, selected));
  if (rows.length < selected) {
    return `Previewed ${previewed} of the ${counted(selected, 'selected record')}, ${matching} ${matching === '1' ? 'matches' : 'match'}.${without}`;
  }
  if (list.complete && failed) return `Previewed ${previewed} of ${counted(selected, 'record')}.${without}`;
  if (list.complete) return selected === 1 ? 'Previewed the only record.' : `Previewed all ${count(selected)} records.`;
  // Only the rule's own Jira scope is known to be ordered newest first.
  const order = run.source === 'LINKED' ? 'the most recently synced pairs'
    : about && !run.query ? 'the newest records' : 'the first records the search returns';
  return `Previewed ${previewed} of ${matching} records: ${order}.${without}`;
}

/**
 * The requests of the previewed records and, when they are only a part of a known total, the same rate for all of them.
 * An ERROR row has no estimate, so it is left out of both.
 */
export function bulkEstimate(list: BulkPreviewRecords, rows: BulkPreviewRow[]): string[] {
  const estimated = rows.filter(row => row.action !== 'ERROR');
  if (estimated.length === 0) return [];
  const jira = estimated.reduce((sum, row) => sum + row.requests.jira, 0);
  const fresh = estimated.reduce((sum, row) => sum + row.requests.fresh, 0);
  const suffix = estimated.length === rows.length ? '' : ' without an error';
  const lines = [`About ${count(jira)} Jira and ${count(fresh)} Freshworks requests for the ${counted(estimated.length, 'previewed record')}${suffix}.`];
  const all = list.complete ? list.records.length : list.total;
  if (all !== null && all > rows.length) {
    const scaled = (n: number) => count(Math.round(n * all / estimated.length));
    lines.push(`About ${scaled(jira)} Jira and ${scaled(fresh)} Freshworks for all ${count(all)} at the same rate.`);
  }
  return lines;
}

export const BULK_CSV_COLUMNS = ['record', 'title', 'action', 'target', 'field', 'current', 'proposed', 'valuesShortened', 'conflict',
  'missingMappings', 'reasons', 'errors', 'jiraRequests', 'freshRequests', 'coverage'] as const;

/**
 * BOM, CRLF, one line per changed field and one for a record without changes. The request counts are on the first line of
 * a record only, so a column sum is right.
 */
export function bulkCsv(rows: BulkPreviewRow[], direction: BulkRun['direction'], coverage: string): string {
  const lines = [BULK_CSV_COLUMNS.join(',')];
  for (const row of rows) {
    const missing = row.missingMappings.map(m => `${m.field}: ${m.value} (${m.effect})`).join('; ');
    (row.changes.length ? row.changes : [undefined]).forEach((change, i) => {
      lines.push([row.id, row.title, row.action, row.target, change?.field, change?.current, change?.proposed,
        row.valuesShortened ? 'yes' : 'no', bulkConflictText(row.conflict, direction), missing, bulkReasons(row).join('; '),
        row.errors.join('; '), i ? '' : row.requests.jira, i ? '' : row.requests.fresh, coverage].map(csvCell).join(','));
    });
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

/** `rule-preview-<slug or name>.csv`, with anything but letters, digits, `_` and `-` as `-`. */
export function bulkCsvFileName(ruleName: string): string {
  const safe = ruleName.replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '');
  return `rule-preview-${safe || 'rule'}.csv`;
}
