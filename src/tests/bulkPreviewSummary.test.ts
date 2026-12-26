import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { loadWebModule, plain } from './helpers/dashboardHarness.js';

// The pure texts, sums and CSV of the bulk rule preview (JFSHD-157, src/web/bulkPreviewSummary.ts).
const summary = loadWebModule('src/web/bulkPreviewSummary.ts', vm.createContext({}));

const row = (id: string, over: Record<string, unknown> = {}) => ({
  id, title: 'Title ' + id, action: 'UPDATE', target: '1' + id, changes: [] as unknown[], valuesShortened: false, conflict: null,
  missingMappings: [] as unknown[], reasons: [] as string[], errors: [] as string[], requests: { jira: 2, fresh: 3 }, ...over,
});
const list = (records: number, total: number | null, complete = total === records) => ({
  records: Array.from({ length: records }, (_, i) => ({ id: 'SD-' + i })), total, complete,
});
const run = (over: Record<string, unknown> = {}) => ({ direction: 'JIRA_TO_FRESH', source: 'LINKED', query: '', limit: 50, ruleName: 'r', ...over });

test('the tiles count the rows by action, conflict and error, and a tile filters them', () => {
  const conflict = { field: 'subject', policy: 'LAST_WINS', keeps: 'TARGET' };
  const rows = [
    row('SD-1', { action: 'CREATE', errors: ['No mapping'] }),
    row('SD-2', { conflict }),
    row('SD-3', { action: 'NO_CHANGE' }),
    row('SD-4', { action: 'SKIP' }),
    row('SD-5', { action: 'ERROR', errors: ['Jira issue SD-5 not found'] }),
  ];
  assert.deepEqual(plain(summary.bulkTiles(rows)), [
    { id: 'create', label: 'Would create', count: 1 }, { id: 'update', label: 'Would update', count: 1 },
    { id: 'noChange', label: 'No change', count: 1 }, { id: 'skipped', label: 'Skipped', count: 1 },
    { id: 'conflicts', label: 'Conflicts', count: 1 }, { id: 'errors', label: 'Errors', count: 2 },
  ]);
  const ids = (tile: string) => plain(summary.bulkRowsOf(rows, tile).map((r: { id: string }) => r.id));
  assert.deepEqual(ids('errors'), ['SD-1', 'SD-5']);
  assert.deepEqual(ids('conflicts'), ['SD-2']);
  assert.deepEqual(ids(''), ['SD-1', 'SD-2', 'SD-3', 'SD-4', 'SD-5']);
});

test('missing mappings and field changes count records, the most frequent first', () => {
  const vip = { field: 'status', value: 'Waiting', effect: 'left unchanged' };
  const user = { field: 'responder_id', value: 'ann@acme.test', effect: 'no matching user: left unset' };
  const change = (field: string) => ({ field, proposed: 'x' });
  const rows = [
    row('SD-1', { missingMappings: [user], changes: [change('subject')] }),
    row('SD-2', { missingMappings: [vip, vip], changes: [change('priority'), change('subject')] }),
    row('SD-3', { missingMappings: [vip], changes: [change('subject')] }),
  ];
  assert.deepEqual(plain(summary.bulkMissingMappings(rows)).map((m: Record<string, unknown>) => [m.field, m.value, m.effect, m.records]), [
    ['status', 'Waiting', 'left unchanged', 2],
    ['responder_id', 'ann@acme.test', 'no matching user: left unset', 1],
  ]);
  assert.deepEqual(plain(summary.bulkFieldChanges(rows)), [{ field: 'subject', records: 3 }, { field: 'priority', records: 1 }]);
});

test('the conflict text names the policy and the side an automatic sync keeps', () => {
  const conflict = (policy: string, keeps: string) => ({ field: 'subject', policy, keeps });
  const prefix = 'subject on the other side differs from its last synced value; ';
  assert.equal(summary.bulkConflictText(conflict('LAST_WINS', 'TARGET'), 'JIRA_TO_FRESH'), prefix + 'LAST_WINS keeps Freshworks');
  assert.equal(summary.bulkConflictText(conflict('LAST_WINS', 'SOURCE'), 'JIRA_TO_FRESH'), prefix + 'LAST_WINS keeps Jira');
  assert.equal(summary.bulkConflictText(conflict('JIRA_WINS', 'TARGET'), 'FRESH_TO_JIRA'), prefix + 'JIRA_WINS keeps Jira');
  assert.equal(summary.bulkConflictText(conflict('FRESH_WINS', 'SOURCE'), 'FRESH_TO_JIRA'), prefix + 'FRESH_WINS keeps Freshworks');
  assert.equal(summary.bulkConflictText(null, 'FRESH_TO_JIRA'), '');
});

test('coverage says which part of the records was previewed and never more than that', () => {
  const jira = { source: 'QUERY' };
  const fresh = { source: 'QUERY', direction: 'FRESH_TO_JIRA' };
  const cases: Array<[number, number | null, number, Record<string, unknown>, string, boolean?]> = [
    [12, 12, 12, {}, 'Previewed all 12 records.'],
    [1, 1, 1, {}, 'Previewed the only record.'],
    [0, 0, 0, {}, 'No records to preview.'],
    [50, 50, 50, {}, 'Previewed all 50 records.'],
    [50, 1240, 50, {}, 'Previewed 50 of 1,240 records: the most recently synced pairs.'],
    // A Jira total is an estimate; only the rule's own JQL is known to be newest first.
    [50, 1240, 50, jira, 'Previewed 50 of about 1,240 records: the newest records.'],
    [50, 1240, 50, { ...jira, query: 'ORDER BY created ASC' }, 'Previewed 50 of about 1,240 records: the first records the search returns.'],
    [50, 1240, 50, fresh, 'Previewed 50 of 1,240 records: the first records the search returns.'],
    // Only the end of the listing proves that it was whole, not an estimate at or below the limit.
    [50, 48, 50, jira, 'Previewed 50 of about 50 records: the newest records.'],
    [12, 40, 12, jira, 'Previewed all 12 records.', true],
    [50, 60, 50, jira, 'Previewed all 50 records.', true],
    [30, 1240, 30, jira, 'Previewed 30 of about 1,240 records: the newest records.'],
    [0, 1240, 0, jira, 'The search returned no records, but it did not reach its end.'],
    [50, null, 50, jira, 'Previewed 50 of at least 50 records: the newest records.'],
    [50, null, 50, fresh, 'Previewed 50 of at least 50 records: the first records the search returns.'],
    [50, 50, 50, fresh, 'Previewed all 50 records.'],
    // While a run is not done.
    [50, 1240, 15, {}, 'Previewed 15 of the 50 selected records, 1,240 match.'],
    [50, 1240, 0, jira, 'Previewed 0 of the 50 selected records, about 1,240 match.'],
    [50, null, 15, fresh, 'Previewed 15 of the 50 selected records, at least 50 match.'],
    [12, 40, 5, jira, 'Previewed 5 of the 12 selected records, 12 match.', true],
    [1, 1, 0, {}, 'Previewed 0 of the 1 selected record, 1 matches.'],
  ];
  const rows = (n: number, failed = 0) => Array.from({ length: n }, (_, i) => row('SD-' + i, i < failed ? { action: 'ERROR' } : {}));
  for (const [records, total, previewed, over, text, complete] of cases) {
    assert.equal(summary.bulkCoverage(list(records, total, complete), rows(previewed), run(over)), text, JSON.stringify([records, total, previewed, over]));
  }
  // A record whose preview failed was not previewed.
  for (const [records, total, done, failed, text] of [
    [12, 12, 12, 12, 'Previewed 0 of 12 records. 12 could not be previewed.'],
    [1, 1, 1, 1, 'Previewed 0 of 1 record. 1 could not be previewed.'],
    [50, 1240, 50, 10, 'Previewed 40 of 1,240 records: the most recently synced pairs. 10 could not be previewed.'],
    [50, 1240, 15, 2, 'Previewed 13 of the 50 selected records, 1,240 match. 2 could not be previewed.'],
  ] as const) assert.equal(summary.bulkCoverage(list(records, total), rows(done, failed), run()), text);
});

test('the estimate adds the rows and extrapolates only from a part of a known total, without the ERROR rows', () => {
  const rows = (n: number, over: Record<string, unknown> = {}) => Array.from({ length: n }, (_, i) => row('SD-' + i, over));
  const failed = row('SD-9', { action: 'ERROR', requests: { jira: 0, fresh: 0 } });
  const estimate = (records: number, total: number | null, previewed: unknown[], complete?: boolean) =>
    plain(summary.bulkEstimate(list(records, total, complete), previewed));

  assert.deepEqual(estimate(50, 1240, rows(50)), [
    'About 100 Jira and 150 Freshworks requests for the 50 previewed records.',
    'About 2,480 Jira and 3,720 Freshworks for all 1,240 at the same rate.',
  ]);
  assert.deepEqual(estimate(12, 12, rows(12)), ['About 24 Jira and 36 Freshworks requests for the 12 previewed records.']);
  assert.deepEqual(estimate(50, null, rows(50)), ['About 100 Jira and 150 Freshworks requests for the 50 previewed records.']);
  // A Jira estimate above a listing that ended is not a number of records.
  assert.deepEqual(estimate(12, 40, rows(12), true), ['About 24 Jira and 36 Freshworks requests for the 12 previewed records.']);
  assert.deepEqual(estimate(50, 100, [...rows(4), failed]), [
    'About 8 Jira and 12 Freshworks requests for the 4 previewed records without an error.',
    'About 200 Jira and 300 Freshworks for all 100 at the same rate.',
  ]);
  assert.deepEqual(estimate(50, 100, [failed, failed]), []);
  assert.deepEqual(estimate(50, 100, []), []);
});

test('the CSV has one line per changed field, request counts once per record, quoting and no formulas', () => {
  const rows = [
    row('SD-1', {
      title: 'Printer, "3rd" floor', target: '101', valuesShortened: true,
      conflict: { field: 'subject', policy: 'JIRA_WINS', keeps: 'SOURCE' },
      changes: [{ field: 'subject', current: 'Old', proposed: '=HYPERLINK("http://x")' }, { field: 'priority', proposed: '3' }, { field: 'cf_note', current: null, proposed: null }],
      missingMappings: [{ field: 'status', value: 'Waiting', effect: 'left unchanged' }, { field: 'cf_site', value: 'Lviv', effect: 'sent as it is' }],
      reasons: [summary.FULL_SYNC_NOTE, 'Rule is disabled; automatic sync will not run'],
    }),
    row('SD-2', { title: 'Line\nbreak', action: 'ERROR', target: null, errors: ['Jira issue SD-2 not found'], requests: { jira: 0, fresh: 0 } }),
  ];
  const conflict = 'subject on the other side differs from its last synced value; JIRA_WINS keeps Jira';
  const missing = 'status: Waiting (left unchanged); cf_site: Lviv (sent as it is)';
  const coverage = '"Previewed all 2 records, then some."';
  const csv: string = summary.bulkCsv(rows, 'JIRA_TO_FRESH', 'Previewed all 2 records, then some.');
  assert.deepEqual(csv.split('\r\n'), [
    '\uFEFFrecord,title,action,target,field,current,proposed,valuesShortened,conflict,missingMappings,reasons,errors,jiraRequests,freshRequests,coverage',
    `SD-1,"Printer, ""3rd"" floor",UPDATE,101,subject,Old,"'=HYPERLINK(""http://x"")",yes,${conflict},${missing},Rule is disabled; automatic sync will not run,,2,3,${coverage}`,
    `SD-1,"Printer, ""3rd"" floor",UPDATE,101,priority,,3,yes,${conflict},${missing},Rule is disabled; automatic sync will not run,,,,${coverage}`,
    `SD-1,"Printer, ""3rd"" floor",UPDATE,101,cf_note,,,yes,${conflict},${missing},Rule is disabled; automatic sync will not run,,,,${coverage}`,
    `SD-2,"Line\nbreak",ERROR,,,,,no,,,,Jira issue SD-2 not found,0,0,${coverage}`,
    '',
  ]);
});

test('the file name keeps letters and digits of the slug or name', () => {
  assert.equal(summary.bulkCsvFileName('it-service-desk'), 'rule-preview-it-service-desk.csv');
  assert.equal(summary.bulkCsvFileName(' Service desk: "IT" / Lviv '), 'rule-preview-Service-desk-IT-Lviv.csv');
  assert.equal(summary.bulkCsvFileName('Заявки ІТ'), 'rule-preview-Заявки-ІТ.csv');
  assert.equal(summary.bulkCsvFileName('../..'), 'rule-preview-rule.csv');
});
