import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { loadWebModule, plain } from './helpers/dashboardHarness.js';

// Reading, checking and reporting the CSV file of a bulk link (JFSHD-185, src/web/csvLinkFile.ts).
const csv = loadWebModule('src/web/csvLinkFile.ts', vm.createContext({ TextDecoder }));

interface Row { row: number; jiraKey: string; freshTicketId: string; outcome: string; reason: string; fileProblem: boolean; jiraIssueId: string }

const bytes = (text: string) => new Uint8Array(Buffer.from(text, 'utf8'));
const read = (text: string): { rows: Row[]; error: string } => plain(csv.readPairFile(bytes(text)));
const file = (...lines: string[]) => read(['jira_key,fresh_ticket_id', ...lines].join('\n'));
const pairs = (rows: Row[]) => rows.map(r => [r.row, r.jiraKey, r.freshTicketId]);
const results = (rows: Row[]) => rows.map(r => [r.outcome, r.reason]);

const NOT_UTF8 = 'The file is not UTF-8 text. In Excel, save it as "CSV UTF-8 (Comma delimited)".';
const NO_HEADER = 'The first row must name the columns jira_key and fresh_ticket_id, each in its own cell, separated by a comma or a semicolon.';
const BOTH = [[2, 'SD-1', '105'], [3, 'SD-2', '106']];

test('a comma file gives one unchecked row per pair', () => {
  const { rows, error } = file('SD-1,105', 'SD-2,106');
  assert.equal(error, '');
  assert.deepEqual(rows[0], {
    row: 2, jiraKey: 'SD-1', freshTicketId: '105', outcome: 'UNCHECKED', reason: '', fileProblem: false, jiraIssueId: '',
    jiraUrl: null, freshUrl: null,
  });
  assert.deepEqual(pairs(rows), BOTH);
});

test('a semicolon file with a BOM is read', () => {
  assert.deepEqual(pairs(read('\uFEFFjira_key;fresh_ticket_id\nSD-1;105\nSD-2;106\n').rows), BOTH);
});

test('CRLF, LF and CR end a line, with or without one after the last row', () => {
  for (const end of ['\r\n', '\n', '\r']) {
    const text = ['jira_key,fresh_ticket_id', 'SD-1,105', 'SD-2,106'].join(end);
    assert.deepEqual(pairs(read(text).rows), BOTH);
    assert.deepEqual(pairs(read(text + end).rows), BOTH);
  }
});

test('quoted cells hold separators, doubled quotes and line breaks without shifting the row numbers', () => {
  const { rows } = read('note,jira_key,fresh_ticket_id\n"a, ""b""\r\nc",SD-1,105\n"x;y","SD-2","106"\n');
  assert.deepEqual(pairs(rows), BOTH);
});

test('the columns may be in any order and their names in any case with spaces around', () => {
  assert.deepEqual(pairs(read(' Fresh_Ticket_ID ,title, JIRA_KEY \n105,first,SD-1\n106,,SD-2').rows), BOTH);
});

test('blank rows are skipped and keep their numbers', () => {
  const { rows } = read('\n,\njira_key,fresh_ticket_id\n\nSD-1,105\n , \nSD-2,106\n\n');
  assert.deepEqual(pairs(rows), [[5, 'SD-1', '105'], [7, 'SD-2', '106']]);
});

test('a comma template filled in by a spreadsheet with semicolons is read', () => {
  assert.deepEqual(pairs(read('jira_key,fresh_ticket_id;\r\nSD-1;105\r\nSD-2;106\r\n').rows), BOTH);
});

test('a report line that a spreadsheet put into one quoted cell is read', () => {
  const { rows, error } = read('row,jira_key,fresh_ticket_id,result,reason\r\n"2,SD-1,105,FAILED,""a, b"""\r\n');
  assert.equal(error, '');
  assert.deepEqual(pairs(rows), [[2, 'SD-1', '105']]);
  assert.equal(rows[0].outcome, 'UNCHECKED');
});

test('under the template header in one cell, whole lines and rows typed into two columns can be mixed', () => {
  assert.deepEqual(pairs(read('jira_key,fresh_ticket_id;\n"SD-1,105";\n",";\nSD-2;106').rows), [BOTH[0], [4, 'SD-2', '106']], 'a blank line in one cell is blank');
  assert.deepEqual(pairs(read('"jira_key,fresh_ticket_id",\nSD-1,105\n"SD-2,106",').rows), BOTH);
  assert.deepEqual(pairs(read('jira_key;fresh_ticket_id,\nSD-1,105\nSD-2;106,').rows), BOTH);
  assert.equal(read('jira_key,fresh_ticket_id;\nSD-1,105;200').rows[0].outcome, 'INVALID', 'a line beside another value is not one');
  // With a further column a text could pass for a pair.
  assert.equal(read('summary;jira_key;fresh_ticket_id,\nSplit;SD-1;105,').error, NO_HEADER);
});

test('the other columns are only text: a comma or a line break in one never makes or hides a pair', () => {
  const contradiction = [['CONFLICT', 'Row 4 pairs SD-20 with #6022.'], ['UNCHECKED', ''], ['CONFLICT', 'Row 2 pairs SD-20 with #6020.']];
  const semicolons = read('jira_key;fresh_ticket_id;summary\nSD-20;6020;Printer\nSD-21;6021;"Printer, second\nfloor"\nSD-20;6022;Moved, see mail');
  assert.deepEqual(results(semicolons.rows), contradiction);
  assert.deepEqual(results(read('jira_key,fresh_ticket_id,summary\nSD-20,6020,Printer\nSD-21,6021,"Printer; second\nfloor"\nSD-20,6022,"Moved, see mail"').rows), contradiction);
  assert.deepEqual(pairs(read('summary;jira_key;fresh_ticket_id;status\nSplit from SD-7, SD-9, 12, see mail;SD-1;105;open').rows), [[2, 'SD-1', '105']]);
  const missing = [['INVALID', 'The Jira issue key is missing. The ticket number is missing.']];
  assert.deepEqual(results(read('summary;jira_key;fresh_ticket_id\nSplit, SD-9, 12;;').rows), missing);
  assert.deepEqual(results(read('summary,jira_key,fresh_ticket_id\n"Split, SD-9, 12",,').rows), missing);
  assert.equal(read('jira_key,fresh_ticket_id\nSD-1;105').rows[0].outcome, 'INVALID', 'a row with another separator than its header is refused, not guessed');
});

test('an empty or blank file is refused', () => {
  for (const text of ['', '  \r\n\t\n', '\uFEFF\n']) assert.deepEqual(read(text), { rows: [], error: 'The file is empty.' });
});

test('UTF-16 with or without a BOM and Windows-1251 are refused', () => {
  const utf16 = Buffer.from('jira_key,fresh_ticket_id\nSD-1,105', 'utf16le');
  const cp1251 = Buffer.concat([Buffer.from('jira_key,fresh_ticket_id,note\nSD-1,105,'), Buffer.from([0xcf, 0xf0, 0xe8])]);
  for (const input of [utf16, Buffer.concat([Buffer.from([0xff, 0xfe]), utf16]), cp1251]) {
    assert.equal(csv.readPairFile(new Uint8Array(input)).error, NOT_UTF8);
  }
});

test('a file over 1 MB is refused, one of exactly 1 MB is read', () => {
  const head = 'jira_key,fresh_ticket_id,note\nSD-1,105,';
  const exact = head + 'x'.repeat(1024 * 1024 - head.length);
  assert.equal(read(exact).error, '');
  assert.equal(read(exact + 'x').error, 'The file is larger than 1 MB. Split it into smaller files.');
});

test('1,000 rows are read and more are refused', () => {
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `SD-${i + 1},${i + 1}`);
  assert.equal(file(...lines(1000)).rows.length, 1000);
  assert.equal(file(...lines(1001)).error, 'The file has 1,001 rows. One run takes at most 1,000: split it into smaller files.');
  assert.match(file(...lines(1204)).error, /^The file has 1,204 rows\./);
});

test('a header without both columns is refused', () => {
  for (const text of ['jira_key,ticket\nSD-1,105', 'jira_key\tfresh_ticket_id\nSD-1\t105', 'SD-1,105', ',,,']) {
    assert.equal(read(text).error, NO_HEADER);
  }
});

test('a doubled column is refused', () => {
  assert.equal(read('jira_key,fresh_ticket_id,Jira_Key\nSD-1,105,SD-2').error, 'The first row names the column jira_key twice.');
  assert.equal(read('jira_key;fresh_ticket_id;fresh_ticket_id').error, 'The first row names the column fresh_ticket_id twice.');
});

test('a quoted value that is never closed names its row', () => {
  const lines = ['SD-1,105', '', 'SD-2,106', 'SD-3,"107\nSD-4,108'];
  assert.equal(file(...lines).error, 'Row 5 opens a quoted value that is never closed.');
  assert.equal(read('"jira_key,fresh_ticket_id\nSD-1,105').error, 'Row 1 opens a quoted value that is never closed.');
});

test('a header without rows is refused', () => {
  assert.equal(read('jira_key,fresh_ticket_id\r\n\r\n,\r\n').error, 'The file has no pairs under the header.');
});

test('a key is upper-cased, a ticket loses its #, and spaces are trimmed', () => {
  assert.deepEqual(pairs(file('  sd-1 , #105 ', 'Ab_2-9,7').rows), [[2, 'SD-1', '105'], [3, 'AB_2-9', '7']]);
});

test('a value that is not a key or a ticket number makes the row invalid', () => {
  const key = (value: string) => `Not a Jira issue key: "${value}". Use a key such as SD-101.`;
  const ticket = (value: string) => `Not a ticket number: "${value}". Use the digits only, for example 105.`;
  const cases: Array<[string, string]> = [
    ['sd 101,1', key('sd 101')], ['SD-0,2', key('SD-0')], ['SD-007,3', key('SD-007')],
    [',4', 'The Jira issue key is missing.'], ['SD-5,', 'The ticket number is missing.'], ['SD-6', 'The ticket number is missing.'],
    ['SD-7,INC-105', ticket('INC-105')], ['SD-8,105.0', ticket('105.0')], ['SD-9,"1,060"', ticket('1,060')],
    ['SD-10,0', ticket('0')], ['SD-11,007', ticket('007')], ['SD-12,9007199254740993', ticket('9007199254740993')],
    ['SD-13,##5', ticket('##5')], ['x,y', `${key('x')} ${ticket('y')}`],
  ];
  const { rows } = file(...cases.map(([line]) => line));
  assert.deepEqual(results(rows), cases.map(([, reason]) => ['INVALID', reason]));
  assert.ok(rows.every(r => r.fileProblem));
});

test('a long wrong value is cut to 40 characters, and the report never makes a valid one of it', () => {
  const cut = `SD-1${'0'.repeat(36)}`;
  const { rows } = file(`${cut}x,1`);
  assert.equal(rows[0].jiraKey, `${cut}…`);
  assert.equal(rows[0].reason, `Not a Jira issue key: "${cut}…". Use a key such as SD-101.`);
  assert.equal(plain(csv.readPairFile(bytes(csv.csvLinkReport(rows)))).rows[0].outcome, 'INVALID');
});

test('a row with more values than the header is never read as a shorter ticket number', () => {
  for (const header of ['jira_key,fresh_ticket_id', 'jira_key,fresh_ticket_id,,']) {
    const [row] = read(`${header}\nSD-1,12,345`).rows;
    assert.deepEqual([row.outcome, row.reason, row.freshTicketId], ['INVALID', 'The row has more values than the header.', '12,345']);
    const again = plain(csv.readPairFile(bytes(csv.csvLinkReport([row])))).rows[0];
    assert.deepEqual([again.outcome, again.freshTicketId], ['INVALID', "'12,345"]);
  }
});

test('every repeat of a pair after its first row is a duplicate', () => {
  const { rows } = file('SD-1,105', 'sd-1,#105', 'SD-1,105');
  assert.deepEqual(results(rows), [['UNCHECKED', ''], ['DUPLICATE', 'Repeats row 2.'], ['DUPLICATE', 'Repeats row 2.']]);
  assert.deepEqual(rows.map(r => r.fileProblem), [false, true, true]);
});

test('one key with two tickets and one ticket with two keys refuse both sides and no other row', () => {
  const { rows } = file('SD-1,105', 'SD-2,200', 'SD-1,106', 'SD-3,200', 'SD-4,400');
  assert.deepEqual(results(rows), [
    ['CONFLICT', 'Row 4 pairs SD-1 with #106.'], ['CONFLICT', 'Row 5 pairs #200 with SD-3.'],
    ['CONFLICT', 'Row 2 pairs SD-1 with #105.'], ['CONFLICT', 'Row 3 pairs #200 with SD-2.'], ['UNCHECKED', ''],
  ]);
  assert.deepEqual(rows.map(r => r.fileProblem), [true, true, true, true, false]);
});

test('every row of a chain of contradictions is a conflict that names the first other row', () => {
  assert.deepEqual(results(file('A-1,1', 'A-1,2', 'B-2,2').rows), [
    ['CONFLICT', 'Row 3 pairs A-1 with #2.'], ['CONFLICT', 'Row 2 pairs A-1 with #1.'], ['CONFLICT', 'Row 3 pairs #2 with A-1.'],
  ]);
});

test('a repeat of a conflicting pair is a conflict too', () => {
  const { rows } = file('SD-1,105', 'SD-1,105', 'SD-1,106');
  assert.deepEqual(rows.map(r => r.outcome), ['CONFLICT', 'CONFLICT', 'CONFLICT']);
  assert.equal(rows[1].reason, 'Row 4 pairs SD-1 with #106.');
});

test('the readable half of an invalid row conflicts with a row that names it', () => {
  const { rows } = file('SD-1,105', 'SD-1,oops', 'SD-2,200', 'bad,200', 'SD-3,300', 'SD-3,300,x', 'SD-4,400', 'SD-5,400,x');
  assert.deepEqual(rows.map(r => r.outcome), ['CONFLICT', 'INVALID', 'CONFLICT', 'INVALID', 'CONFLICT', 'INVALID', 'UNCHECKED', 'INVALID']);
  assert.equal(rows[0].reason, 'Row 3 names SD-1 too, without a readable ticket number.');
  assert.equal(rows[2].reason, 'Row 5 names #200 too, without a readable issue key.');
  assert.equal(rows[4].reason, 'Row 7 names SD-3 too, without a readable ticket number.');
});

const checked = (row: number, jiraKey: string, freshTicketId: string, jiraIssueId: string, outcome = 'READY') =>
  ({ row, jiraKey, freshTicketId, jiraIssueId, outcome, reason: '', fileProblem: false });

test('two keys of one moved issue with different tickets make its ready rows conflicts, once', () => {
  const rows = [checked(2, 'OLD-1', '105', '10'), checked(3, 'SD-2', '200', '20'), checked(4, 'NEW-1', '106', '10'),
    checked(5, 'SD-6', '600', ''), checked(6, 'SD-7', '700', '')];
  csv.markMovedKeys(rows);
  assert.deepEqual(results(rows), [
    ['CONFLICT', 'The same Jira issue as NEW-1 in row 4, which pairs it with #106.'], ['READY', ''],
    ['CONFLICT', 'The same Jira issue as OLD-1 in row 2, which pairs it with #105.'], ['READY', ''], ['READY', ''],
  ]);
  assert.ok(rows.every(r => !r.fileProblem));
  const once = structuredClone(rows);
  csv.markMovedKeys(rows);
  assert.deepEqual(rows, once);
});

test('a moved key leaves a row that already has another outcome', () => {
  const rows = [checked(2, 'OLD-1', '105', '10', 'CONFLICT'), checked(3, 'NEW-1', '106', '10')];
  csv.markMovedKeys(rows);
  assert.deepEqual(results(rows), [['CONFLICT', ''], ['CONFLICT', 'The same Jira issue as OLD-1 in row 2, which pairs it with #105.']]);
});

test('the tiles list only outcomes with rows, in a fixed order, and add up to the rows', () => {
  const outcomes = ['FAILED', 'INVALID', 'READY', 'UNCHECKED', 'READY', 'NO_ACCESS', 'DUPLICATE'];
  const tiles = plain(csv.csvLinkTiles(outcomes.map(outcome => ({ outcome }))));
  assert.deepEqual(tiles.map((t: { id: string; label: string; count: number }) => [t.id, t.label, t.count]), [
    ['UNCHECKED', 'Not checked', 1], ['READY', 'Ready to link', 2], ['DUPLICATE', 'Repeated in the file', 1],
    ['INVALID', 'Invalid row', 1], ['NO_ACCESS', 'No access', 1], ['FAILED', 'Failed', 1],
  ]);
  assert.equal(csv.csvLinkLabel('SUBTASKS'), 'Sub-tasks to confirm');
});

test('the report has a BOM, CRLF, quoted cells and harmless formulas', () => {
  const [row] = file('"=HYPERLINK(""http://x"")",105').rows;
  const report: string = csv.csvLinkReport([{ ...row, reason: 'one, "two"' }]);
  assert.equal(report, '\uFEFFrow,jira_key,fresh_ticket_id,result,reason\r\n'
    + '2,"\'=HYPERLINK(""http://x"")",105,INVALID,"one, ""two"""\r\n');
});

test('a spreadsheet that saves the report changes no value in it, whatever its list separator is', () => {
  const [ready] = file('SD-1,105').rows;
  const refused = file('"x;=6*7;",205', '"a\n=6*8\t=6*9",206', 'SD-4,007', 'SD-5,12.000', 'SD-6,"1,060"', 'SD-7,12;500', "SD-8,'9").rows;
  const report: string = csv.csvLinkReport([{ ...ready, outcome: 'FAILED', reason: 'Reading the pair from Jira failed (HTTP 500); check the row again' }, ...refused]);
  assert.equal(report.split('\r\n').length, 1 + 8 + 1, 'one line per row');
  assert.doesNotMatch(report, /[;\t]/, 'nothing to split a line at');
  const cells = report.split('\r\n').slice(1, -1).map(line => line.split(',').slice(1, 3).join());
  // As numbers, the refused tickets would be 7, 12, 1060 and so on: other tickets, maybe.
  assert.deepEqual(cells, ['SD-1,105', 'x -=6*7 -,205', 'a -=6*8 -=6*9,206', "SD-4,'007", "SD-5,'12.000", 'SD-6,"\'1', "SD-7,'12 -500", "SD-8,'9"]);
  assert.match(report, /FAILED,Reading the pair from Jira failed \(HTTP 500\) - check the row again/);
  const again = read(report);
  assert.deepEqual(again.rows.map(row => row.outcome), ['UNCHECKED', ...Array(7).fill('INVALID')]);
  assert.deepEqual(pairs(read(csv.csvLinkReport(again.rows)).rows), pairs(again.rows), 'and once more');
});

test('a report can be the next file', () => {
  const { rows } = file('SD-1,105', 'SD-1,105', 'SD-2,200', 'SD-2,201', 'oops,5', 'SD-3,');
  const again = plain(csv.readPairFile(bytes(csv.csvLinkReport(rows))));
  assert.equal(again.error, '');
  assert.equal(again.rows.length, rows.length);
  assert.deepEqual(pairs(again.rows), pairs(rows));
});

test('the template is the header only', () => {
  assert.equal(read(csv.CSV_LINK_TEMPLATE).error, 'The file has no pairs under the header.');
});
