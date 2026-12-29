// The CSV file of a bulk link (JFSHD-185): reading and checking the pairs, and the report that can be the next file.
import { csvCell } from '../services/http/csv.js';
import type { PairLinkStatus } from './dto.js';

export const CSV_LINK_MAX_BYTES = 1024 * 1024;
export const CSV_LINK_MAX_ROWS = 1000;
export const CSV_LINK_TOO_LARGE = 'The file is larger than 1 MB. Split it into smaller files.';
/** The header only: a sample pair left in the file could be linked by mistake. */
export const CSV_LINK_TEMPLATE = 'jira_key,fresh_ticket_id\r\n';

/** UNCHECKED: the server has not answered for the row. INVALID and DUPLICATE come from the file itself, as some CONFLICT rows do. */
export type CsvLinkOutcome = PairLinkStatus | 'UNCHECKED' | 'INVALID' | 'DUPLICATE';

export interface CsvLinkRow {
  /** The row a spreadsheet shows: records of the file counted from 1, the header and blank ones included. */
  row: number;
  /** Upper-cased when valid; otherwise the cell as typed, cut like in `reason`. */
  jiraKey: string;
  /** Digits only when valid; otherwise the cell as typed, cut like in `reason`. */
  freshTicketId: string;
  outcome: CsvLinkOutcome;
  reason: string;
  /** Refused by the file itself: never sent to the server. */
  fileProblem: boolean;
  /** '' until the server names it. */
  jiraIssueId: string;
  jiraUrl: string | null;
  freshUrl: string | null;
}

/** The outcomes in the order of the tiles. */
const LABELS: Array<[CsvLinkOutcome, string]> = [
  ['UNCHECKED', 'Not checked'], ['READY', 'Ready to link'], ['LINKED', 'Linked now'], ['ALREADY_LINKED', 'Already linked'],
  ['DUPLICATE', 'Repeated in the file'], ['CONFLICT', 'Conflict'], ['INVALID', 'Invalid row'], ['IGNORED', 'Ignored record'],
  ['CREATING', 'Unfinished creation'], ['SUBTASKS', 'Sub-tasks to confirm'], ['OUT_OF_SCOPE', 'Outside the rule'],
  ['NOT_FOUND', 'Not found'], ['NO_ACCESS', 'No access'], ['BUSY', 'Busy now'], ['FAILED', 'Failed'],
];

const COLUMNS = ['jira_key', 'fresh_ticket_id'];

/** RFC 4180 records. `unclosed` is the number of the record that opens a quoted cell and never closes it, else 0. */
function parseCsv(text: string, separator: string): { records: string[][]; unclosed: number } {
  const records: string[][] = [];
  let record: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char !== '"') cell += char;
      else if (text[i + 1] === '"') cell += text[++i];
      else quoted = false;
    } else if (char === '"' && cell === '') {
      quoted = true;
    } else if (char === separator) {
      record.push(cell);
      cell = '';
    } else if (char === '\r' || char === '\n') {
      if (char === '\r' && text[i + 1] === '\n') i++;
      records.push([...record, cell]);
      record = [];
      cell = '';
    } else {
      cell += char;
    }
  }
  if (quoted) return { records, unclosed: records.length + 1 };
  if (record.length || cell) records.push([...record, cell]);
  return { records, unclosed: 0 };
}

const isBlank = (cells: string[]): boolean => cells.every(cell => !cell.trim());

/** A record that is a whole line in its first cell, taken apart at `separator`; any other one as it is. */
function unwrapLine(cells: string[], separator: string): string[] {
  const [first, ...rest] = cells;
  if (!isBlank(rest) || !first.includes(separator)) return cells;
  const { records, unclosed } = parseCsv(first, separator);
  return records.length === 1 && !unclosed ? records[0] : cells;
}

const unclosedError = (row: number): string => `Row ${row} opens a quoted value that is never closed.`;

/**
 * The records under the header and where the two columns are, or why the file cannot be used. A spreadsheet with another
 * list separator than the file keeps each line in one cell. Saved again, a line with quotes in it is one quoted cell; and
 * above rows typed into two columns, the header of the template is one cell (`inner` is its separator). The latter is
 * accepted for just these two columns: a text in a further one, split at its commas, could pass for a pair.
 */
function findTable(text: string): { error: string } | { records: string[][]; header: number; names: string[] } {
  let unclosedHeader = 0;
  for (const inner of ['', ',', ';']) {
    for (const separator of [',', ';']) {
      const { records: lines, unclosed } = parseCsv(text, separator);
      const records = lines.map(cells => (inner || cells.length === 1 ? unwrapLine(cells, inner || separator) : cells));
      const header = records.findIndex(cells => !isBlank(cells));
      if (header < 0) {
        unclosedHeader ||= unclosed;
        continue;
      }
      const names = records[header].map(name => name.trim().toLowerCase());
      // Trailing separators add no column: a value under them is one too many.
      while (!names[names.length - 1]) names.pop();
      if (!COLUMNS.every(column => names.includes(column)) || (inner && names.length > COLUMNS.length)) continue;
      const twice = COLUMNS.find(column => names.indexOf(column) !== names.lastIndexOf(column));
      if (twice) return { error: `The first row names the column ${twice} twice.` };
      if (unclosed) return { error: unclosedError(unclosed) };
      return { records, header, names };
    }
  }
  return {
    error: unclosedHeader ? unclosedError(unclosedHeader)
      : 'The first row must name the columns jira_key and fresh_ticket_id, each in its own cell, separated by a comma or a semicolon.',
  };
}

/** A wrong value for display; cut, it ends in `…`, so the report never makes a valid one of it. */
const shortened = (value: string): string => (value.length > 40 ? `${value.slice(0, 40)}…` : value);

/** A row as the file gives it, with the halves of its pair that can be read ('' when one cannot). */
function readRow(number: number, cells: string[], names: string[]): { row: CsvLinkRow; key: string; ticket: string } {
  const [keyCell, ticketCell] = COLUMNS.map(column => (cells[names.indexOf(column)] ?? '').trim());
  const extra = cells.slice(names.length);
  const tooLong = !isBlank(extra);
  const upper = keyCell.toUpperCase();
  const key = /^[A-Z][A-Z0-9_]*-[1-9]\d*$/.test(upper) ? upper : '';
  const digits = ticketCell.replace(/^#/, '');
  const isTicket = /^[1-9]\d*$/.test(digits) && Number.isSafeInteger(Number(digits));
  const ticket = isTicket && !tooLong ? digits : '';

  const problems: string[] = [];
  if (!keyCell) problems.push('The Jira issue key is missing.');
  else if (!key) problems.push(`Not a Jira issue key: "${shortened(keyCell)}". Use a key such as SD-101.`);
  if (!ticketCell) problems.push('The ticket number is missing.');
  else if (!isTicket) problems.push(`Not a ticket number: "${shortened(ticketCell)}". Use the digits only, for example 105.`);
  if (tooLong) problems.push('The row has more values than the header.');

  // With values too many, the ticket keeps all of them: the report, read as the next file, must not give a valid number.
  const shownTicket = tooLong ? [ticketCell, ...extra.map(cell => cell.trim())].join(',') : ticket || ticketCell;
  return {
    key,
    ticket,
    row: {
      row: number,
      jiraKey: key || shortened(keyCell),
      freshTicketId: shortened(shownTicket),
      outcome: problems.length ? 'INVALID' : 'UNCHECKED',
      reason: problems.join(' '),
      fileProblem: problems.length > 0,
      jiraIssueId: '',
      jiraUrl: null,
      freshUrl: null,
    },
  };
}

/**
 * Per name, its first item and the first one with another value: for any value, one of the two is the first item that
 * disagrees with it.
 */
function firstDisagreeing<T>(items: T[], nameOf: (item: T) => string, valueOf: (item: T) => string): (item: T) => T | undefined {
  const found = new Map<string, { first: T; other?: T }>();
  for (const item of items) {
    const name = nameOf(item);
    if (!name) continue;
    const entry = found.get(name);
    if (!entry) found.set(name, { first: item });
    else if (!entry.other && valueOf(item) !== valueOf(entry.first)) entry.other = item;
  }
  return item => {
    const entry = found.get(nameOf(item));
    return entry && (valueOf(entry.first) !== valueOf(item) ? entry.first : entry.other);
  };
}

/** Refuses every row that names a record another row pairs differently, and every repeat of a pair. */
function refuseContradictions(entries: Array<ReturnType<typeof readRow>>): void {
  const sameKey = firstDisagreeing(entries, e => e.key, e => e.ticket);
  const sameTicket = firstDisagreeing(entries, e => e.ticket, e => e.key);
  const firstRowOfPair = new Map<string, number>();
  for (const entry of entries) {
    const { row, key, ticket } = entry;
    if (row.outcome === 'INVALID') continue;
    const byKey = sameKey(entry);
    const byTicket = sameTicket(entry);
    const pair = `${key} ${ticket}`;
    const repeated = firstRowOfPair.get(pair);
    if (byKey && (!byTicket || byKey.row.row < byTicket.row.row)) {
      row.outcome = 'CONFLICT';
      row.reason = byKey.ticket ? `Row ${byKey.row.row} pairs ${key} with #${byKey.ticket}.`
        : `Row ${byKey.row.row} names ${key} too, without a readable ticket number.`;
    } else if (byTicket) {
      row.outcome = 'CONFLICT';
      row.reason = byTicket.key ? `Row ${byTicket.row.row} pairs #${ticket} with ${byTicket.key}.`
        : `Row ${byTicket.row.row} names #${ticket} too, without a readable issue key.`;
    } else if (repeated) {
      row.outcome = 'DUPLICATE';
      row.reason = `Repeats row ${repeated}.`;
    } else {
      firstRowOfPair.set(pair, row.row);
      continue;
    }
    row.fileProblem = true;
  }
}

/** The pairs of a CSV file, each UNCHECKED or with its file problem, or the reason the whole file cannot be used. */
export function readPairFile(bytes: Uint8Array): { rows: CsvLinkRow[]; error: string } {
  const failed = (error: string) => ({ rows: [], error });
  const empty = 'The file is empty.';
  if (bytes.every(byte => byte === 32 || (byte >= 9 && byte <= 13))) return failed(empty);
  if (bytes.length > CSV_LINK_MAX_BYTES) return failed(CSV_LINK_TOO_LARGE);
  const notUtf8 = 'The file is not UTF-8 text. In Excel, save it as "CSV UTF-8 (Comma delimited)".';
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return failed(notUtf8);
  }
  if (text.includes('\0')) return failed(notUtf8);
  if (!text.trim()) return failed(empty);

  const table = findTable(text);
  if ('error' in table) return failed(table.error);
  const data = table.records
    .map((cells, i) => ({ number: i + 1, cells }))
    .slice(table.header + 1)
    .filter(({ cells }) => !isBlank(cells));
  if (data.length === 0) return failed('The file has no pairs under the header.');
  if (data.length > CSV_LINK_MAX_ROWS) {
    const [has, most] = [data.length, CSV_LINK_MAX_ROWS].map(n => n.toLocaleString('en-US'));
    return failed(`The file has ${has} rows. One run takes at most ${most}: split it into smaller files.`);
  }

  const entries = data.map(({ number, cells }) => readRow(number, cells, table.names));
  refuseContradictions(entries);
  return { rows: entries.map(entry => entry.row), error: '' };
}

/** Two keys of one moved issue: the READY rows of an issue that the rows pair with more than one ticket become CONFLICT. */
export function markMovedKeys(rows: CsvLinkRow[]): void {
  const sameIssue = firstDisagreeing(rows, row => row.jiraIssueId, row => row.freshTicketId);
  for (const row of rows) {
    const other = row.outcome === 'READY' ? sameIssue(row) : undefined;
    if (!other) continue;
    row.outcome = 'CONFLICT';
    row.reason = `The same Jira issue as ${other.jiraKey} in row ${other.row}, which pairs it with #${other.freshTicketId}.`;
  }
}

/** The outcomes that have rows, so the counts add up to the number of rows. */
export function csvLinkTiles(rows: CsvLinkRow[]): Array<{ id: CsvLinkOutcome; label: string; count: number }> {
  return LABELS.map(([id, label]) => ({ id, label, count: rows.filter(row => row.outcome === id).length })).filter(tile => tile.count > 0);
}

export function csvLinkLabel(outcome: CsvLinkOutcome): string {
  return LABELS.find(([id]) => id === outcome)![1];
}

/**
 * BOM, CRLF, one line per row; `readPairFile` reads it back, also after a spreadsheet saved it. One that splits at
 * semicolons or tabs ignores the quotes inside a line, so no cell holds one of them or a line break.
 */
export function csvLinkReport(rows: CsvLinkRow[]): string {
  const cell = (value: string | number) => csvCell(String(value).replace(/[;\t\r\n]+/g, ' -'));
  // A spreadsheet would make a number of a refused value such as 007, 12.000 or 108,300, maybe that of another ticket.
  const ticket = (value: string) => (/^(?![1-9]\d*$)[^']/.test(value) ? `'${value}` : value);
  const lines = rows.map(r => [r.row, r.jiraKey, ticket(r.freshTicketId), r.outcome, r.reason].map(cell).join(','));
  return '\uFEFF' + ['row,jira_key,fresh_ticket_id,result,reason', ...lines].join('\r\n') + '\r\n';
}
