import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { dashboardHtml as html, loadSyncApp, plain } from './helpers/dashboardHarness.js';

// The Many records mode of the rule preview dialog (JFSHD-157): the record listing, the batches of five, Stop, Continue,
// the dropped late answers and the texts, for a saved rule and for the rule editor's unsaved draft.

type Answer = { status?: number; data: unknown };
type Sent = { url: string; body: any };

const rowOf = (id: string) => ({
  id, title: 'Title ' + id, action: 'UPDATE', target: '9', changes: [{ field: 'subject', current: 'a', proposed: 'b' }], valuesShortened: false,
  conflict: null, missingMappings: [], reasons: [], errors: [], requests: { jira: 2, fresh: 3 },
});
const records = (n: number, total: number | null = n) => ({
  records: Array.from({ length: n }, (_, i) => ({ id: 'SD-' + (i + 1) })), total, complete: total === n,
});
const rule = { id: 'r1', name: 'Service desk', slug: 'service-desk', direction: 'BIDIRECTIONAL' };

/** A dashboard whose preview routes answer from `listing` and `batch`; `hold` keeps answers back until `release`. */
function dashboard() {
  const downloads: Array<{ name: string; blob: Blob }> = [];
  let blob: Blob;
  const context = vm.createContext({
    localStorage: { getItem: () => null, setItem: () => {} },
    document: {
      hidden: false, documentElement: { classList: { contains: () => false } },
      createElement: () => ({ href: '', download: '', click() { downloads.push({ name: this.download, blob }); }, remove() {} }),
      body: { appendChild: () => {} },
    },
    window: { location: { origin: 'http://127.0.0.1:3000', assign: () => {}, replace: () => {} }, addEventListener: () => {} },
    Headers, Blob,
    URL: { createObjectURL: (value: Blob) => { blob = value; return 'blob:1'; }, revokeObjectURL: () => {} },
    console: { ...console, error: () => {}, warn: () => {} },
    setInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {},
  });
  const app = loadSyncApp(context);
  const sent: Sent[] = [];
  const server = {
    listing: { data: records(12) } as Answer,
    batch: (ids: string[]): Answer => ({ data: { rows: ids.map(rowOf), stopped: null } }),
    hold: false,
    waiting: [] as Array<() => void>,
  };
  context.apiRequest = async (url: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    sent.push({ url, body });
    const answer = url.endsWith('/records') ? server.listing : server.batch(body.records);
    if (server.hold) await new Promise<void>(resolve => server.waiting.push(resolve));
    const status = answer.status ?? 200;
    return { ok: status < 300, status, json: async () => answer.data };
  };
  app.integrations = [rule];
  const release = () => { server.waiting.shift()!(); };
  return { app, context, sent, server, release, downloads };
}

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

function openMany(d: ReturnType<typeof dashboard>, over: Record<string, unknown> = {}) {
  d.app.openPreview({ ...rule, ...over });
  d.app.setPreviewMode('many');
}

test('the dialog opens on One record; Many records starts with the linked pairs and 50, for a new draft only with a query', () => {
  const d = dashboard();
  d.app.openPreview(rule);
  assert.equal(d.app.previewMode, 'one');
  assert.equal(d.app.bulkSource, 'LINKED');
  assert.equal(d.app.bulkLimit, 50);
  assert.equal(d.app.bulkHasPairs, true);

  d.app.wizardPayload = () => ({ id: 'r1', direction: 'JIRA_TO_FRESH' });
  d.app.wizardDraftReady = () => true;
  d.app.openDraftPreview();
  assert.equal(d.app.bulkSource, 'LINKED', 'the draft of a saved rule has its pairs');

  d.app.wizardPayload = () => ({ direction: 'JIRA_TO_FRESH', name: 'New' });
  d.app.openDraftPreview();
  assert.equal(d.app.bulkHasPairs, false);
  assert.equal(d.app.bulkSource, 'QUERY');
});

test('Run lists the records once and previews them five at a time, one request after another, with progress', async () => {
  const d = dashboard();
  openMany(d);
  d.server.hold = true;
  const done = d.app.runBulkPreview();
  assert.equal(d.app.bulkRunning, true);
  assert.equal(d.app.bulkProgress, 'Listing records...');
  assert.equal(d.app.bulkCoverageText, '');
  assert.deepEqual(plain(d.sent), [{ url: '/api/integrations/preview-bulk/records', body: { integrationId: 'r1', direction: 'JIRA_TO_FRESH', source: 'LINKED', limit: 50 } }]);

  d.release();
  await flush();
  assert.equal(d.sent.length, 2, 'one batch at a time');
  assert.equal(d.app.bulkProgress, 'Previewed 0 of 12');
  d.release();
  await flush();
  assert.equal(d.app.bulkRows.length, 5);
  assert.equal(d.app.bulkProgress, 'Previewed 5 of 12');
  assert.equal(d.app.bulkCoverageText, 'Previewed 5 of the 12 selected records, 12 match.');
  d.release();
  await flush();
  d.release();
  await done;

  assert.deepEqual(plain(d.sent.slice(1)).map((r: Sent) => [r.url, r.body]), [
    ['/api/integrations/preview-bulk', { integrationId: 'r1', direction: 'JIRA_TO_FRESH', records: ['SD-1', 'SD-2', 'SD-3', 'SD-4', 'SD-5'] }],
    ['/api/integrations/preview-bulk', { integrationId: 'r1', direction: 'JIRA_TO_FRESH', records: ['SD-6', 'SD-7', 'SD-8', 'SD-9', 'SD-10'] }],
    ['/api/integrations/preview-bulk', { integrationId: 'r1', direction: 'JIRA_TO_FRESH', records: ['SD-11', 'SD-12'] }],
  ]);
  assert.equal(d.app.bulkRows.length, 12);
  assert.equal(d.app.bulkRunning, false);
  assert.equal(d.app.bulkProgress, '');
  assert.equal(d.app.bulkCanContinue, false);
  assert.equal(d.app.bulkCoverageText, 'Previewed all 12 records.');
  assert.deepEqual(plain(d.app.bulkEstimateLines), ['About 24 Jira and 36 Freshworks requests for the 12 previewed records.']);
});

test('a query run sends the trimmed query and the limit, and keeps the run when the form changes afterwards', async () => {
  const d = dashboard();
  openMany(d);
  Object.assign(d.app, { previewSource: 'fresh', bulkSource: 'QUERY', bulkQuery: '  status:2 ', bulkLimit: 25 });
  d.server.listing = { data: records(25, 90) };
  await d.app.runBulkPreview();
  assert.deepEqual(plain(d.sent[0].body), { integrationId: 'r1', direction: 'FRESH_TO_JIRA', source: 'QUERY', query: 'status:2', limit: 25 });
  Object.assign(d.app, { previewSource: 'jira', bulkSource: 'LINKED', bulkLimit: 100 });
  assert.equal(d.app.bulkCoverageText, 'Previewed 25 of 90 records: the first records the search returns.');
  assert.equal(d.app.bulkConflict({ conflict: { field: 'summary', policy: 'LAST_WINS', keeps: 'TARGET' } }),
    'summary on the other side differs from its last synced value; LAST_WINS keeps Jira');

  // A blank query is not sent: the rule's own scope.
  Object.assign(d.app, { bulkSource: 'QUERY', bulkQuery: '   ' });
  await d.app.runBulkPreview();
  assert.deepEqual(plain(d.sent.at(-6)!.body), { integrationId: 'r1', direction: 'JIRA_TO_FRESH', source: 'QUERY', limit: 100 });
});

test('a draft is sent as it was when the dialog opened', async () => {
  const d = dashboard();
  d.app.wizardDraftReady = () => true;
  d.app.wizardPayload = () => ({ name: 'New', direction: 'JIRA_TO_FRESH' });
  d.app.openDraftPreview();
  d.app.wizardPayload = () => ({ name: 'Edited later', direction: 'JIRA_TO_FRESH' });
  d.app.setPreviewMode('many');
  d.server.listing = { data: records(1) };
  await d.app.runBulkPreview();
  const draft = { name: 'New', direction: 'JIRA_TO_FRESH' };
  assert.deepEqual(plain(d.sent), [
    { url: '/api/integrations/preview-bulk/records', body: { rule: draft, direction: 'JIRA_TO_FRESH', source: 'QUERY', limit: 50 } },
    { url: '/api/integrations/preview-bulk', body: { rule: draft, direction: 'JIRA_TO_FRESH', records: ['SD-1'] } },
  ]);
  d.app.exportBulkCsv();
  assert.equal(d.downloads[0].name, 'rule-preview-New.csv');
});

test('Stop ends the run after the request in flight and keeps the rows; Continue previews the rest', async () => {
  const d = dashboard();
  openMany(d);
  d.server.hold = true;
  const done = d.app.runBulkPreview();
  d.release();
  await flush();
  d.app.stopBulkPreview();
  assert.equal(d.app.bulkRunning, true, 'the request in flight still counts');
  d.release();
  await done;
  assert.equal(d.sent.length, 2);
  assert.equal(d.app.bulkRows.length, 5);
  assert.equal(d.app.bulkRunning, false);
  assert.equal(d.app.bulkStopped, '');
  assert.equal(d.app.bulkCanContinue, true);
  assert.equal(d.app.bulkCoverageText, 'Previewed 5 of the 12 selected records, 12 match.');

  d.server.hold = false;
  await d.app.continueBulkPreview();
  assert.equal(d.sent.length, 4, 'the records are not listed again');
  assert.deepEqual(plain(d.sent[2].body.records), ['SD-6', 'SD-7', 'SD-8', 'SD-9', 'SD-10']);
  assert.equal(d.app.bulkRows.length, 12);
  assert.equal(d.app.bulkCanContinue, false);
});

test('a rate limit ends the run with its reason, a failed request with the error; both offer Continue', async () => {
  const d = dashboard();
  openMany(d);
  const until = '2026-12-25T10:00:00.000Z';
  const reason = `The Jira site is rate limited until ${until}; try again after that`;
  d.app.timeZone = 'utc';
  d.server.batch = ids => ({ data: { rows: [rowOf(ids[0])], stopped: { reason, pausedUntil: until } } });
  await d.app.runBulkPreview();
  assert.equal(d.app.bulkStopped, `Stopped: The Jira site is rate limited until ${d.app.formatDate(until)}; try again after that.`);
  assert.equal(d.app.bulkRows.length, 1);
  assert.equal(d.app.bulkCanContinue, true);
  assert.equal(d.sent.length, 2);

  d.server.batch = () => ({ status: 500, data: { error: 'Internal server error' } });
  await d.app.continueBulkPreview();
  assert.equal(d.app.bulkStopped, 'Stopped: Internal server error');
  assert.deepEqual(plain(d.sent[2].body.records), ['SD-2', 'SD-3', 'SD-4', 'SD-5', 'SD-6']);
  assert.equal(d.app.bulkRows.length, 1);
  assert.equal(d.app.bulkCanContinue, true);

  d.server.batch = () => { throw new Error('Failed to fetch'); };
  await d.app.continueBulkPreview();
  assert.equal(d.app.bulkStopped, 'Stopped: Failed to fetch');

  d.server.batch = ids => ({ data: { rows: ids.map(rowOf), stopped: null } });
  await d.app.continueBulkPreview();
  assert.equal(d.app.bulkStopped, '');
  assert.equal(d.app.bulkRows.length, 12);
});

test('the listing: a rate limit reads as stopped, a bad query belongs to its field, and neither offers Continue', async () => {
  const d = dashboard();
  openMany(d);
  d.app.bulkSource = 'QUERY';
  const until = '2026-12-25T10:00:00.000Z';
  d.server.listing = { status: 429, data: { error: `The Jira site is rate limited until ${until}; try again after that`, pausedUntil: until } };
  await d.app.runBulkPreview();
  assert.equal(d.app.bulkStopped, `Stopped: The Jira site is rate limited until ${d.app.formatDate(until)}; try again after that.`);
  assert.equal(d.app.bulkQueryError, '');
  assert.equal(d.app.bulkCanContinue, false);
  assert.equal(d.app.bulkCoverageText, '');

  d.server.listing = { status: 400, data: { error: "Error in the JQL Query: Expecting operator but got 'x'.", field: 'query' } };
  d.app.bulkQuery = 'project x';
  await d.app.runBulkPreview();
  assert.equal(d.app.bulkQueryError, "Error in the JQL Query: Expecting operator but got 'x'.");
  assert.equal(d.app.bulkStopped, '');
  assert.equal(d.app.bulkQuery, 'project x');
  assert.equal(d.app.bulkRunning, false);
  assert.equal(d.app.bulkCanContinue, false);

  // A refusal of the rule is not about the query.
  d.server.listing = { status: 400, data: { error: 'Integration has no Jira and Freshworks connections assigned' } };
  await d.app.runBulkPreview();
  assert.equal(d.app.bulkStopped, 'Stopped: Integration has no Jira and Freshworks connections assigned');
  assert.equal(d.app.bulkQueryError, '');

  d.server.listing = { status: 500, data: { error: 'Request failed with status code 502' } };
  await d.app.runBulkPreview();
  assert.equal(d.app.bulkStopped, 'Stopped: Request failed with status code 502');
  assert.equal(d.app.bulkQueryError, '');
  assert.equal(d.app.bulkCanContinue, false);
});

test('late answers are dropped after closing, opening another preview, switching the mode and running again', async () => {
  const abandon: Array<[string, (app: any) => void]> = [
    ['close', app => { app.previewModalOpen = false; }],
    ['another preview', app => { app.openPreview({ ...rule, id: 'r2' }); }],
    ['mode', app => { app.setPreviewMode('one'); }],
  ];
  for (const [name, leave] of abandon) {
    const d = dashboard();
    openMany(d);
    d.server.hold = true;
    const done = d.app.runBulkPreview();
    d.release();
    await flush();
    leave(d.app);
    d.release();
    await done;
    assert.equal(d.sent.length, 2, `${name}: no further request`);
    assert.equal(d.app.bulkRows.length, 0, `${name}: no rows`);
  }

  // Running again: the answer of the first listing adds nothing to the second run.
  const d = dashboard();
  openMany(d);
  d.server.hold = true;
  const first = d.app.runBulkPreview();
  d.server.listing = { data: records(1) };
  const second = d.app.runBulkPreview();
  d.release();
  await first;
  assert.equal(d.app.bulkList, null);
  assert.equal(d.app.bulkRunning, true, 'the second run goes on');
  d.release();
  await flush();
  d.release();
  await second;
  assert.equal(d.app.bulkRows.length, 1);
  assert.equal(d.app.bulkRunning, false);
});

test('switching the mode keeps the rows so far and drops the one record preview in flight', async () => {
  const d = dashboard();
  openMany(d);
  d.server.hold = true;
  const done = d.app.runBulkPreview();
  d.release();
  await flush();
  d.release();
  await flush();
  d.app.setPreviewMode('one');
  assert.equal(d.app.bulkRunning, false);
  assert.equal(d.app.bulkRows.length, 5);
  d.release();
  await done;
  d.app.setPreviewMode('many');
  assert.equal(d.app.bulkRows.length, 5);
  assert.equal(d.app.bulkCanContinue, true);

  const seq = d.app.previewSeq;
  d.app.previewLoading = true;
  d.app.setPreviewMode('one');
  assert.equal(d.app.previewSeq, seq + 1);
  assert.equal(d.app.previewLoading, false);
});

test('tiles filter the records, a row opens, and the labels of a row', async () => {
  const d = dashboard();
  openMany(d);
  d.server.listing = { data: records(2) };
  d.server.batch = () => ({ data: { rows: [
    { ...rowOf('SD-1'), reasons: ['Shows a full sync. A normal poll writes only the fields whose source changed since the last sync.', 'Other'] },
    { ...rowOf('SD-2'), action: 'NO_CHANGE', changes: [] },
  ], stopped: null } });
  await d.app.runBulkPreview();
  assert.deepEqual(plain(d.app.bulkTileList).map((t: { label: string; count: number }) => `${t.label}: ${t.count}`),
    ['Would create: 0', 'Would update: 1', 'No change: 1', 'Skipped: 0', 'Conflicts: 0', 'Errors: 0']);
  d.app.toggleBulkFilter('noChange');
  assert.deepEqual(plain(d.app.bulkVisibleRows).map((r: { id: string }) => r.id), ['SD-2']);
  d.app.toggleBulkFilter('noChange');
  assert.equal(d.app.bulkFilter, '');
  assert.equal(d.app.bulkVisibleRows.length, 2);

  assert.equal(d.app.bulkIsOpen('SD-1'), false);
  d.app.toggleBulkRow('SD-1');
  assert.equal(d.app.bulkIsOpen('SD-1'), true);
  d.app.toggleBulkRow('SD-1');
  assert.equal(d.app.bulkIsOpen('SD-1'), false);

  const [first, second] = d.app.bulkRows;
  assert.equal(d.app.bulkActionLabel(second.action), 'NO CHANGE');
  assert.equal(d.app.bulkChangedCount(first), '1 changed field');
  assert.equal(d.app.bulkChangedCount(second), '0 changed fields');
  assert.equal(d.app.bulkChangedCount({ action: 'ERROR', changes: [] }), '');
  assert.deepEqual(plain(d.app.bulkRowReasons(first)), ['Other']);
});

test('Export CSV downloads the rows so far of a stopped run, with its coverage on every line', async () => {
  const d = dashboard();
  openMany(d);
  d.app.exportBulkCsv();
  assert.equal(d.downloads.length, 0, 'nothing to export before a run');
  d.server.batch = ids => ({ data: { rows: ids.map(rowOf), stopped: { reason: 'r', pausedUntil: 'T' } } });
  await d.app.runBulkPreview();
  d.app.exportBulkCsv();
  const [download] = d.downloads;
  assert.equal(download.name, 'rule-preview-service-desk.csv');
  assert.equal(download.blob.type, 'text/csv;charset=utf-8');
  const lines = (await download.blob.text()).split('\r\n');
  assert.equal(lines.length, 7);
  assert.equal(lines[1], 'SD-1,Title SD-1,UPDATE,9,subject,a,b,no,,,,,2,3,"Previewed 5 of the 12 selected records, 12 match."');
});

test('markup: the switch, the form, the live lines and the fixed notes of Many records', () => {
  const start = html.indexOf('id="preview-dialog"');
  const dialog = html.slice(start, html.indexOf('</dialog>', start));
  for (const text of [
    '>One record</button>', '>Many records</button>', '>Linked pairs of this rule</option>', '>Records matching a query</option>',
    "Leave blank for every record in the rule's scope",
    'An estimate for a full sync. Comments, attachments, images, sub-tasks and retries add more.',
    'Shows a full sync. A normal poll writes only the fields whose source changed since the last sync.',
    'Not previewed: comments, attachments, inline images, subtasks',
  ]) assert.ok(dialog.includes(text), text);
  assert.deepEqual(dialog.match(/aria-live="polite" [^>]*x-text="[^"]+"/g)?.map(m => m.replace(/.*x-text=/, '')), ['"bulkProgress"', '"bulkCoverageText"']);
  assert.ok(dialog.includes(':aria-expanded="bulkIsOpen(row.id) ? \'true\' : \'false\'"'));
  assert.ok(dialog.includes(':aria-pressed="bulkFilter === tile.id ? \'true\' : \'false\'"'));
});
