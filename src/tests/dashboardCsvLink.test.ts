import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { loadSyncApp, plain } from './helpers/dashboardHarness.js';

// The "Link pairs from CSV" dialog of Synced issues (JFSHD-185): reading the file, the batches of ten, Stop, the waits for
// a rate limit, the failures, the confirmation, closing with something to lose, the late answers and the downloads.
// The file rules themselves are in csvLinkFile.test.ts.

type Pair = { jiraKey: string; freshTicketId: number };
type Sent = { url: string; step: 'check' | 'link'; body: { basis?: string; pairs: Pair[] } };
type Answer = { status?: number; data?: unknown; fail?: string };

const rule = { id: 'r1', name: 'Service desk', jiraProjectKey: 'SD', enabled: false, jiraConnectionId: 'j', freshConnectionId: 'f', direction: 'BIDIRECTIONAL' };
const START = Date.parse('2026-12-28T10:00:00.000Z');

const answerRow = (pair: Pair, status: string, over: Record<string, unknown> = {}) => ({
  ...pair, status, reason: '', jiraIssueId: 'id-' + pair.jiraKey,
  jiraUrl: 'https://acme.atlassian.net/browse/' + pair.jiraKey, freshUrl: 'https://acme.freshservice.com/a/tickets/' + pair.freshTicketId, ...over,
});

/** Every pair READY on a check and LINKED on a link, unless `statuses` names another status for its key. */
const answers = (sent: Sent, statuses: Record<string, string> = {}, basis = 'b1'): Answer => ({
  data: { basis, stopped: null, rows: sent.body.pairs.map(pair => answerRow(pair, statuses[pair.jiraKey] ?? (sent.step === 'link' ? 'LINKED' : 'READY'))) },
});

function dashboard(options: { confirm?: boolean } = {}) {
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
    Headers, Blob, TextDecoder,
    URL: { createObjectURL: (value: Blob) => { blob = value; return 'blob:1'; }, revokeObjectURL: () => {} },
    console: { ...console, error: () => {}, warn: () => {} },
    setInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {},
  });
  const app = loadSyncApp(context);
  // The clock the waits read; each wait step moves it on.
  const clock = { now: START, delays: [] as number[], onDelay: () => {} };
  context.clock = clock;
  vm.runInContext('Date.now = () => clock.now', context);
  app.linkPushDelay = async (ms: number) => { clock.delays.push(ms); clock.now += ms; clock.onDelay(); };

  const sent: Sent[] = [];
  const server = {
    answer: (request: Sent, _n: number): Answer => answers(request),
    hold: false,
    waiting: [] as Array<() => void>,
  };
  context.apiRequest = async (url: string, init: { body: string }) => {
    const request: Sent = { url, step: url.endsWith('/check') ? 'check' : 'link', body: JSON.parse(init.body) };
    sent.push(request);
    const answer = server.answer(request, sent.length);
    if (server.hold) await new Promise<void>(resolve => server.waiting.push(resolve));
    if (answer.fail) throw new Error(answer.fail);
    const status = answer.status ?? 200;
    // As fetch: a body that is not JSON rejects.
    return { ok: status < 300, status, json: async () => answer.data ?? JSON.parse('<html>') };
  };

  const asked: any[] = [];
  const confirm = { answer: options.confirm ?? true };
  app.askConfirm = async (question: unknown) => { asked.push(plain(question)); return confirm.answer; };
  const listed = { count: 0 };
  app.fetchLinks = async () => { listed.count++; };
  app.integrations = [rule];
  app.connections = [
    { id: 'j', name: 'Acme Jira', type: 'jira', usedBy: [], config: { baseUrl: 'https://acme.atlassian.net' } },
    { id: 'f', name: 'Acme Desk', type: 'fresh', usedBy: [], config: { domain: 'acme.freshservice.com' } },
  ];
  const release = () => { server.waiting.shift()!(); };
  return { app, context, sent, server, release, downloads, asked, confirm, clock, listed };
}

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

/** What a file input's change event gives: the file, and a value the dashboard clears. */
function chosen(text: string, name = 'pairs.csv', size?: number) {
  const bytes = new TextEncoder().encode(text);
  let reads = 0;
  const file = { name, size: size ?? bytes.length, arrayBuffer: async () => { reads++; return bytes.slice().buffer; } };
  const target = { files: [file], value: 'C:\\fakepath\\' + name };
  return { event: { target }, target, reads: () => reads };
}

const pairs = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `SD-${from + i},${100 + from + i}`);
const csv = (...lines: string[]) => ['jira_key,fresh_ticket_id', ...lines].join('\r\n') + '\r\n';

async function opened(text: string, options: { confirm?: boolean } = {}) {
  const d = dashboard(options);
  d.app.openCsvLink();
  await d.app.loadCsvLinkFile(chosen(text).event);
  return d;
}

const outcomes = (app: any) => plain(app.csvLink.rows.map((row: any) => row.outcome));
const tally = (app: any) => Object.fromEntries(app.csvLinkTileList.map((tile: any) => [tile.id, tile.count]));

test('opening starts empty and picks the only rule with both connections', () => {
  const d = dashboard();
  d.app.integrations = [rule, { id: 'r2', name: 'No connections', jiraProjectKey: 'HR' }];
  d.app.openCsvLink();
  assert.equal(d.app.csvLinkOpen, true);
  assert.deepEqual(plain(d.app.csvLink), {
    integrationId: 'r1', fileName: '', fileError: '', rows: [], basis: '', running: '', stopping: false, message: '', waitingUntil: '', filter: '', shown: 100,
  });
  assert.equal(d.app.csvLinkRule.id, 'r1');
  assert.equal(d.app.csvLinkStatus, '');

  d.app.integrations = [rule, { ...rule, id: 'r3' }];
  d.app.openCsvLink();
  assert.equal(d.app.csvLink.integrationId, '');
  assert.equal(d.app.csvLinkRule, null);
  assert.equal(d.sent.length, 0);
});

test('a file over 1 MB is refused by its size before it is read, and the input is cleared', async () => {
  const d = dashboard();
  d.app.openCsvLink();
  const file = chosen(csv('SD-1,105'), 'big.csv', 1024 * 1024 + 1);
  await d.app.loadCsvLinkFile(file.event);
  assert.equal(file.reads(), 0);
  assert.equal(file.target.value, '', 'the same file can be chosen again');
  assert.equal(d.app.csvLink.fileError, 'The file is larger than 1 MB. Split it into smaller files.');
  assert.equal(d.app.csvLink.fileName, 'big.csv');
  assert.equal(d.app.csvLink.rows.length, 0);

  // A file the browser cannot read any more, then a good one in its place.
  await d.app.loadCsvLinkFile({ target: { files: [{ name: 'gone.csv', size: 3, arrayBuffer: async () => { throw new Error('NotReadableError'); } }], value: 'x' } });
  assert.equal(d.app.csvLink.fileError, 'The file could not be read. Choose it again.');
  await d.app.loadCsvLinkFile(chosen(csv('SD-1,105')).event);
  assert.equal(d.app.csvLink.fileError, '');
  assert.equal(d.app.csvLink.rows.length, 1);
});

test('every outcome the file itself gives is shown with its reason, and only the other rows can be checked', async () => {
  const d = await opened(csv('SD-1,105', 'SD-1,105', 'SD-2,106', 'SD-2,107', 'not a key,108'));
  assert.deepEqual(outcomes(d.app), ['UNCHECKED', 'DUPLICATE', 'CONFLICT', 'CONFLICT', 'INVALID']);
  assert.deepEqual(tally(d.app), { UNCHECKED: 1, DUPLICATE: 1, CONFLICT: 2, INVALID: 1 });
  assert.equal(d.app.csvLinkUnchecked, 1);
  assert.equal(d.app.csvLinkRetry, 0, 'the file must be corrected, not checked again');
  assert.equal(d.app.csvLinkStatus, '1 row is not checked yet');

  await d.app.runCsvLink('check');
  assert.deepEqual(plain(d.sent.map(r => r.body.pairs)), [[{ jiraKey: 'SD-1', freshTicketId: 105 }]]);
  assert.equal(d.app.csvLinkStatus, '1 pair is ready to link');

  await d.app.loadCsvLinkFile(chosen('key,ticket\nSD-1,1\n').event);
  assert.equal(d.app.csvLink.fileError, 'The first row must name the columns jira_key and fresh_ticket_id, each in its own cell, separated by a comma or a semicolon.');
  assert.equal(d.app.csvLink.rows.length, 0);
  assert.equal(d.app.csvLinkStatus, '');
});

test('the check sends ten pairs per request, one request after another, and nothing but the pairs', async () => {
  const lines = Array.from({ length: 23 }, (_, i) => `sd-${i + 1},#${101 + i},secret note ${i}`);
  const d = dashboard();
  d.app.openCsvLink();
  await d.app.loadCsvLinkFile(chosen(['jira_key,fresh_ticket_id,note', ...lines, 'bad,1,x'].join('\n'), 'customer-names.csv').event);
  assert.equal(d.app.csvLinkStatus, '23 rows are not checked yet');
  d.server.hold = true;
  const done = d.app.runCsvLink('check');
  await flush();
  assert.equal(d.sent.length, 1, 'one request at a time');
  assert.equal(d.app.csvLink.running, 'check');
  assert.equal(d.app.csvLinkStatus, 'Checked 0 of 23 rows');
  d.release();
  await flush();
  assert.equal(d.app.csvLinkStatus, 'Checked 10 of 23 rows');
  await d.app.runCsvLink('check');
  assert.equal(d.sent.length, 2, 'a second click starts nothing');
  d.release();
  await flush();
  d.release();
  await done;

  assert.deepEqual(d.sent.map(r => r.url), Array(3).fill('/api/integrations/r1/links/bulk/check'));
  assert.deepEqual(d.sent.map(r => r.body.pairs.length), [10, 10, 3]);
  assert.deepEqual(plain(d.sent[0].body), { pairs: Array.from({ length: 10 }, (_, i) => ({ jiraKey: 'SD-' + (i + 1), freshTicketId: 101 + i })) });
  assert.doesNotMatch(JSON.stringify(d.sent), /secret|customer|bad|note/);
  assert.equal(d.app.csvLink.running, '');
  assert.equal(d.app.csvLink.basis, 'b1');
  assert.equal(d.app.csvLinkStatus, '23 pairs are ready to link');
  assert.equal(d.listed.count, 0, 'a check changes nothing');
});

test('answers are written to their rows, two keys of one moved issue are excluded, and the counts add up', async () => {
  const d = await opened(csv('NEW-1,101', 'OLD-1,102', 'SD-3,103', 'SD-4,104'));
  d.server.answer = request => ({ data: { basis: 'b1', stopped: null, rows: [...request.body.pairs].reverse().map(pair => {
    if (pair.jiraKey === 'SD-3') return answerRow(pair, 'NOT_FOUND', { reason: 'Freshworks ticket #103 was not found', jiraUrl: null, jiraIssueId: undefined });
    if (pair.jiraKey === 'SD-4') return answerRow(pair, 'ALREADY_LINKED');
    return answerRow(pair, 'READY', { jiraIssueId: '900' });
  }) } });
  await d.app.runCsvLink('check');
  assert.deepEqual(outcomes(d.app), ['CONFLICT', 'CONFLICT', 'NOT_FOUND', 'ALREADY_LINKED']);
  assert.equal(d.app.csvLink.rows[0].reason, 'The same Jira issue as OLD-1 in row 3, which pairs it with #102.');
  assert.equal(d.app.csvLink.rows[2].reason, 'Freshworks ticket #103 was not found');
  assert.deepEqual(plain([d.app.csvLink.rows[2].jiraIssueId, d.app.csvLink.rows[2].jiraUrl, d.app.csvLink.rows[2].freshUrl]), ['', null, 'https://acme.freshservice.com/a/tickets/103']);
  assert.deepEqual(tally(d.app), { ALREADY_LINKED: 1, CONFLICT: 2, NOT_FOUND: 1 });
  assert.equal(d.app.csvLinkStatus, 'No pair to link');
  assert.equal(d.app.csvLinkReady, 0);
  assert.equal(d.app.csvLinkRetry, 3);
  assert.equal(d.app.csvLinkOutcomeLabel('NOT_FOUND'), 'Not found');
  assert.deepEqual(['READY', 'LINKED', 'CONFLICT', 'FAILED', 'DUPLICATE', 'UNCHECKED'].map(o => d.app.csvLinkOutcomeClass(o)),
    ['status-success', 'status-success', 'status-failed', 'status-failed', 'status-skipped', 'status-skipped']);
});

test('two keys of one moved issue are found when they were answered in different requests', async () => {
  const d = await opened(csv('OLD-1,900', ...pairs(10), 'NEW-1,901'));
  d.server.answer = request => ({ data: { basis: 'b1', stopped: null, rows: request.body.pairs.map(pair =>
    answerRow(pair, 'READY', /^(OLD|NEW)/.test(pair.jiraKey) ? { jiraIssueId: '77' } : {})) } });
  await d.app.runCsvLink('check');
  assert.equal(d.sent.length, 2);
  assert.deepEqual(outcomes(d.app), ['CONFLICT', ...Array(10).fill('READY'), 'CONFLICT']);
});

test('Stop ends the run after the request in flight; the next run goes on with the rows left', async () => {
  const d = await opened(csv(...pairs(15)));
  d.server.hold = true;
  const done = d.app.runCsvLink('check');
  d.app.stopCsvLink();
  assert.equal(d.app.csvLink.stopping, true);
  assert.equal(d.app.csvLink.running, 'check', 'the request in flight still counts');
  d.release();
  await done;
  assert.equal(d.sent.length, 1);
  assert.equal(d.app.csvLink.running, '');
  assert.equal(d.app.csvLink.message, '');
  assert.equal(d.app.csvLinkReady, 10);
  assert.equal(d.app.csvLinkStatus, '5 rows are not checked yet');
  d.app.stopCsvLink();
  assert.equal(d.app.csvLink.stopping, true, 'nothing runs, so nothing changes');

  d.server.hold = false;
  await d.app.runCsvLink('check');
  assert.deepEqual(d.sent[1].body.pairs.map(p => p.jiraKey), ['SD-11', 'SD-12', 'SD-13', 'SD-14', 'SD-15']);
  assert.equal(d.app.csvLinkReady, 15);
});

test('a rate limit is waited out in steps of one second and the rows without an answer are asked again, on a check and on a link', async () => {
  for (const step of ['check', 'link'] as const) {
    const d = await opened(csv(...pairs(3)));
    if (step === 'link') await d.app.runCsvLink('check');
    const before = d.sent.length;
    const until = new Date(START + 2500).toISOString();
    d.server.answer = (request, n) => n === before + 1
      ? { data: { basis: 'b1', rows: [answerRow(request.body.pairs[0], step === 'link' ? 'LINKED' : 'READY')], stopped: { reason: 'The Jira site is rate limited', pausedUntil: until } } }
      : answers(request);
    const texts: string[] = [];
    d.clock.onDelay = () => { texts.push(d.app.csvLinkStatus); assert.equal(d.app.csvLink.waitingUntil, until); };
    d.app.timeZone = 'utc';
    await d.app.runCsvLink(step);

    assert.deepEqual(d.clock.delays, [1000, 1000, 1000], step);
    const progress = step === 'link' ? 'Linked 1 of 3 pairs' : 'Checked 1 of 3 rows';
    assert.equal(texts[0], `Rate limit reached, going on at ${d.app.formatDate(until)}. ${progress}`);
    assert.deepEqual(d.sent.at(-1)!.body.pairs.map(p => p.jiraKey), ['SD-2', 'SD-3'], step);
    assert.equal(d.app.csvLink.waitingUntil, '');
    assert.equal(d.app.csvLink.message, '');
    assert.equal(d.app.csvLinkStatus, step === 'link' ? '3 pairs linked' : '3 pairs are ready to link');
    assert.equal(d.listed.count, step === 'link' ? 1 : 0, 'the pairs list is loaded once after a link run');
  }
});

test('Stop ends a wait for a rate limit; a pause that has already ended is still one step', async () => {
  for (const step of ['check', 'link'] as const) {
    const d = await opened(csv(...pairs(2)));
    if (step === 'link') await d.app.runCsvLink('check');
    const paused = (at: number) => () => ({ data: { basis: 'b1', rows: [], stopped: { reason: 'Rate limited', pausedUntil: new Date(at).toISOString() } } });
    d.server.answer = paused(START + 3_600_000);
    d.clock.onDelay = () => d.app.stopCsvLink();
    const before = d.sent.length;
    await d.app.runCsvLink(step);
    assert.equal(d.clock.delays.length, 1, step);
    assert.equal(d.sent.length, before + 1, step);
    assert.deepEqual([d.app.csvLink.running, d.app.csvLink.waitingUntil, d.app.csvLink.message], ['', '', ''], step);
    assert.deepEqual(outcomes(d.app), Array(2).fill(step === 'link' ? 'READY' : 'UNCHECKED'));

    // This clock ahead of the server's: one step between two requests, never a tight loop.
    d.clock.delays.length = 0;
    d.clock.onDelay = () => {};
    d.server.answer = (request, n) => (n === before + 2 ? paused(START - 60_000)() : answers(request));
    await d.app.runCsvLink(step);
    assert.deepEqual(d.clock.delays, [1000], step);
    assert.equal(d.app.csvLinkStatus, step === 'link' ? '2 pairs linked' : '2 pairs are ready to link');
  }
});

test('closing while a link waits for a rate limit sends nothing more', async () => {
  const d = await opened(csv(...pairs(2)));
  await d.app.runCsvLink('check');
  const checks = d.sent.length;
  d.server.answer = (request, n) => (n > checks + 1 ? answers(request)
    : { data: { basis: 'b1', rows: [], stopped: { reason: 'Rate limited', pausedUntil: new Date(START + 2500).toISOString() } } });
  d.clock.onDelay = () => { void d.app.requestCloseCsvLink(); };
  await d.app.confirmCsvLink();
  await flush();
  assert.equal(d.app.csvLinkOpen, false);
  assert.equal(d.sent.length, checks + 1);
});

test('a stop without a time ends the run with its reason; the rows without an answer keep their outcome', async () => {
  const d = await opened(csv(...pairs(12)));
  const reason = 'Jira rejected the credentials of its connection (HTTP 401); renew them on the Connections tab, then continue';
  d.server.answer = request => ({ data: { basis: 'b1', rows: [answerRow(request.body.pairs[0], 'READY')], stopped: { reason } } });
  await d.app.runCsvLink('check');
  assert.equal(d.sent.length, 1);
  assert.equal(d.clock.delays.length, 0);
  assert.equal(d.app.csvLink.message, reason);
  assert.equal(d.app.csvLinkUnchecked, 11);

  d.server.answer = request => answers(request);
  await d.app.runCsvLink('check');
  assert.equal(d.app.csvLink.message, '', 'a new run clears it');
  assert.equal(d.app.csvLinkReady, 12);
});

test('a failed request ends the run with its error; the rows of a failed link go back to not checked', async () => {
  const failures: Array<[Answer, string]> = [
    [{ fail: 'Failed to fetch' }, 'Failed to fetch'],
    [{ status: 500, data: { error: 'Internal server error' } }, 'Internal server error'],
    [{ status: 502 }, 'Request failed (HTTP 502)'],
    [{ status: 200 }, 'Request failed (HTTP 200)'],
    [{ status: 409, data: { error: 'The Jira connection cannot be read' } }, 'The Jira connection cannot be read'],
  ];
  for (const [failure, message] of failures) {
    const d = await opened(csv(...pairs(12)));
    d.server.answer = (request, n) => (n === 2 ? failure : answers(request));
    await d.app.runCsvLink('check');
    assert.equal(d.app.csvLink.message, message);
    assert.equal(d.app.csvLink.running, '');
    assert.deepEqual([d.app.csvLinkReady, d.app.csvLinkUnchecked], [10, 2], message);

    d.server.answer = request => answers(request);
    await d.app.runCsvLink('check');
    const before = d.sent.length;
    d.server.answer = (request, n) => (n === before + 2 ? failure : answers(request));
    await d.app.confirmCsvLink();
    assert.equal(d.app.csvLink.message, message);
    // The server may have linked the two of the failed request: the next check tells.
    assert.deepEqual(tally(d.app), { UNCHECKED: 2, LINKED: 10 }, message);
    assert.equal(d.app.csvLink.rows[10].jiraUrl, null);
    assert.equal(d.listed.count, 1);
  }
});

test('a check answered under other connections asks again for every row read from the earlier ones', async () => {
  const d = await opened(csv(...pairs(12), 'bad,1'));
  // The connections of the rule change after the first request.
  d.server.answer = (request, n) => (n === 1 ? answers(request, { 'SD-1': 'NOT_FOUND', 'SD-2': 'LINKED' }) : answers(request, {}, 'b2'));
  await d.app.runCsvLink('check');
  assert.equal(d.app.csvLink.basis, 'b2');
  // SD-1 (not found on the old site) and SD-3 to SD-10 (ready there) are asked again; a linked row stays.
  assert.deepEqual(d.sent.at(-1)!.body.pairs.map(p => p.jiraKey), ['SD-1', 'SD-3', 'SD-4', 'SD-5', 'SD-6', 'SD-7', 'SD-8', 'SD-9', 'SD-10']);
  assert.deepEqual(tally(d.app), { READY: 11, LINKED: 1, INVALID: 1 });
});

test('a link refused because the connections changed keeps the linked rows and asks to check the others again', async () => {
  const d = await opened(csv(...pairs(12), 'bad,1'));
  d.server.answer = request => answers(request, { 'SD-12': 'CONFLICT' });
  await d.app.runCsvLink('check');
  const error = 'The connections of this rule changed since the check; check the rows again';
  const before = d.sent.length;
  d.server.answer = (request, n) => (n === before + 2 ? { status: 409, data: { error, changed: true } } : answers(request));
  await d.app.confirmCsvLink();
  assert.deepEqual(d.sent[before].body.basis, 'b1');
  assert.equal(d.app.csvLink.message, error);
  assert.equal(d.app.csvLink.basis, '');
  assert.deepEqual(tally(d.app), { UNCHECKED: 2, LINKED: 10, INVALID: 1 });
});

test('Check again resets what did not end well and goes on behind rows that fail again', async () => {
  const d = await opened(csv(...pairs(14), 'bad,1'));
  d.server.answer = request => answers(request, { 'SD-1': 'FAILED', 'SD-2': 'BUSY', 'SD-3': 'ALREADY_LINKED', 'SD-4': 'IGNORED' });
  d.server.hold = true;
  const first = d.app.runCsvLink('check');
  d.app.stopCsvLink();
  d.release();
  await first;
  d.server.hold = false;
  assert.equal(d.app.csvLinkRetry, 3);
  assert.equal(d.app.csvLinkUnchecked, 4);

  await d.app.recheckCsvLink();
  assert.deepEqual(d.sent[1].body.pairs.map(p => p.jiraKey), ['SD-1', 'SD-2', 'SD-4', 'SD-11', 'SD-12', 'SD-13', 'SD-14']);
  assert.deepEqual(tally(d.app), { READY: 10, ALREADY_LINKED: 1, INVALID: 1, IGNORED: 1, BUSY: 1, FAILED: 1 });
});

test('linking is offered only when every row is checked, and asks with what it will do', async () => {
  const d = await opened(csv(...pairs(2), 'bad,1'), { confirm: false });
  await d.app.confirmCsvLink();
  assert.equal(d.asked.length, 0, 'nothing is checked yet');
  d.server.answer = () => ({ data: { basis: 'b1', rows: [], stopped: { reason: 'stopped' } } });
  d.app.csvLink.rows[0].outcome = 'READY';
  await d.app.confirmCsvLink();
  assert.equal(d.asked.length, 0, 'one row is not checked');

  d.app.csvLink.rows[0].outcome = 'UNCHECKED';
  d.server.answer = request => answers(request);
  await d.app.runCsvLink('check');
  const checks = d.sent.length;
  await d.app.confirmCsvLink();
  assert.deepEqual(d.asked, [{
    title: 'Link 2 pairs',
    message: 'Sync Hub links 2 Jira issues with their Freshworks tickets under the rule "Service desk". Nothing is written to Jira or Freshworks.',
    details: [
      'Jira: Acme Jira (acme.atlassian.net)',
      'Freshworks: Acme Desk (acme.freshservice.com)',
      'Existing comments, notes and attachments count as already synced and are not copied',
      'Differences between the two records stay as they are; later changes sync by the rule',
      'Sync Hub checked that the records exist, not that they belong together. There is no bulk undo: pairs are unlinked one by one',
      "The rule's JQL and trigger filters were not checked: later changes of a record that does not match them can be skipped",
      '1 other row is left out',
    ],
    confirmLabel: 'Link 2 pairs',
  }]);
  assert.equal(d.sent.length, checks, 'answered no: nothing is sent');
  assert.equal(d.app.csvLinkReady, 2);

  const on = await opened(csv('SD-1,101'), { confirm: false });
  on.app.integrations = [{ ...rule, enabled: true }];
  await on.app.runCsvLink('check');
  await on.app.confirmCsvLink();
  assert.equal(on.asked[0].title, 'Link 1 pair');
  assert.equal(on.asked[0].message, 'Sync Hub links 1 Jira issue with its Freshworks ticket under the rule "Service desk". Nothing is written to Jira or Freshworks.');
  assert.deepEqual(on.asked[0].details.slice(6), ['This rule is on: a record that changes before its row is linked can get a new copy on the other side']);
});

test('a confirmed link sends the ready pairs with the basis, ten per request', async () => {
  const d = await opened(csv(...pairs(11), 'SD-90,190', 'bad,1'));
  d.server.answer = request => answers(request, request.step === 'check' ? { 'SD-90': 'NOT_FOUND' } : {});
  await d.app.runCsvLink('check');
  const before = d.sent.length;
  await d.app.confirmCsvLink();
  assert.equal(d.asked.length, 1);
  assert.deepEqual(d.asked[0].details.slice(6), ['2 other rows are left out']);
  assert.deepEqual(plain(d.sent.slice(before).map(r => [r.url, r.body.basis, r.body.pairs.length])),
    [['/api/integrations/r1/links/bulk', 'b1', 10], ['/api/integrations/r1/links/bulk', 'b1', 1]]);
  assert.deepEqual(tally(d.app), { LINKED: 11, INVALID: 1, NOT_FOUND: 1 });
  assert.equal(d.app.csvLinkStatus, '11 pairs linked');
  assert.equal(d.listed.count, 1);
});

test('closing asks while a run is active or there are results, and not when there is nothing to lose', async () => {
  const empty = await opened(csv('SD-1,101', 'bad,2'), { confirm: false });
  await empty.app.requestCloseCsvLink();
  assert.equal(empty.asked.length, 0, 'the rows of a file alone are not worth a question');
  assert.equal(empty.app.csvLinkOpen, false);

  const d = await opened(csv(...pairs(2)), { confirm: false });
  await d.app.runCsvLink('check');
  await d.app.requestCloseCsvLink();
  assert.deepEqual(d.asked.at(-1), {
    title: 'Close and discard the results?', message: 'Download the report first to keep them. Pairs already linked stay linked.',
    confirmLabel: 'Discard and close', cancelLabel: 'Keep open', tone: 'danger',
  });
  assert.equal(d.app.csvLinkOpen, true);
  d.confirm.answer = true;
  await d.app.requestCloseCsvLink();
  assert.equal(d.app.csvLinkOpen, false);
  await d.app.requestCloseCsvLink();
  assert.equal(d.asked.length, 2, 'closed already');

  for (const step of ['check', 'link'] as const) {
    const running = await opened(csv(...pairs(25)), { confirm: false });
    if (step === 'link') await running.app.runCsvLink('check');
    running.server.hold = true;
    running.confirm.answer = true;
    const done = step === 'check' ? running.app.runCsvLink('check') : running.app.confirmCsvLink();
    await flush();
    running.confirm.answer = false;
    await running.app.requestCloseCsvLink();
    assert.equal(running.asked.at(-1).title, step === 'link' ? 'Stop linking?' : 'Stop checking?');
    assert.equal(running.asked.at(-1).confirmLabel, 'Stop and close');
    assert.equal(running.app.csvLinkOpen, true);
    running.confirm.answer = true;
    await running.app.requestCloseCsvLink();
    assert.equal(running.app.csvLinkOpen, false);
    const sent = running.sent.length;
    running.release();
    await done;
    assert.equal(running.sent.length, sent, 'no request after the close');
    // The request in flight linked its pairs: the list shows them.
    assert.equal(running.listed.count, step === 'link' ? 1 : 0);
  }
});

test('a dialog the browser closed by itself is shown again with the question when there is something to lose', async () => {
  const fake = () => {
    const calls: string[] = [];
    return { calls, open: false, showModal() { this.open = true; calls.push('showModal'); }, close() { this.open = false; calls.push('close'); } };
  };
  const d = await opened(csv('SD-1,101'), { confirm: false });
  const dialog = fake();
  d.app.$refs = { csvLinkDialog: dialog };
  d.app.onCsvLinkClosed();
  assert.equal(d.app.csvLinkOpen, false, 'nothing to lose: the state follows the dialog');
  d.app.onCsvLinkClosed();

  d.app.openCsvLink();
  await d.app.loadCsvLinkFile(chosen(csv('SD-1,101')).event);
  await d.app.runCsvLink('check');
  d.app.onCsvLinkClosed();
  await flush();
  assert.deepEqual(dialog.calls, ['showModal']);
  assert.equal(d.asked.length, 1);
  assert.equal(d.app.csvLinkOpen, true);
  assert.equal(d.app.csvLinkReady, 1, 'the results are kept');
});

test('late answers after a close, another file or another rule are dropped', async () => {
  const actions: Array<[string, (d: Awaited<ReturnType<typeof opened>>) => unknown]> = [
    ['close', d => d.app.requestCloseCsvLink()],
    ['reopen', d => d.app.openCsvLink()],
  ];
  for (const [name, act] of actions) {
    const d = await opened(csv(...pairs(12)));
    d.server.hold = true;
    const done = d.app.runCsvLink('check');
    await act(d);
    const rows = plain(d.app.csvLink.rows);
    d.release();
    await done;
    assert.equal(d.sent.length, 1, name);
    assert.deepEqual(plain(d.app.csvLink.rows), rows, name);
    assert.equal(d.app.csvLink.basis, '', name);
  }

  // A file read that ends after another one was chosen.
  const d = dashboard();
  d.app.openCsvLink();
  let finish!: () => void;
  const slow = { name: 'slow.csv', size: 10, arrayBuffer: () => new Promise<ArrayBuffer>(resolve => { finish = () => resolve(new TextEncoder().encode(csv('SD-9,9')).buffer); }) };
  const first = d.app.loadCsvLinkFile({ target: { files: [slow], value: 'x' } });
  await d.app.loadCsvLinkFile(chosen(csv('SD-1,101')).event);
  finish();
  await first;
  assert.equal(d.app.csvLink.fileName, 'pairs.csv');
  assert.equal(d.app.csvLink.rows[0].jiraKey, 'SD-1');

  // A file read that ends while a run is active: the run and its rows stay.
  const late = d.app.loadCsvLinkFile({ target: { files: [slow], value: 'x' } });
  d.server.hold = true;
  const run = d.app.runCsvLink('check');
  finish();
  await late;
  assert.deepEqual([d.app.csvLink.fileName, d.app.csvLink.running], ['pairs.csv', 'check']);
  d.release();
  await run;
  d.server.hold = false;
  assert.equal(d.app.csvLinkReady, 1);
  d.app.csvLink.rows[0].outcome = 'UNCHECKED';

  // A confirmation answered after the rule changed.
  await d.app.runCsvLink('check');
  let answer!: (yes: boolean) => void;
  d.app.askConfirm = () => new Promise<boolean>(resolve => { answer = resolve; });
  const before = d.sent.length;
  const asked = d.app.confirmCsvLink();
  d.app.selectCsvLinkRule();
  answer(true);
  await asked;
  assert.equal(d.sent.length, before);
});

test('another rule forgets the answers of the server and keeps what the file itself refuses', async () => {
  const d = await opened(csv('SD-1,101', 'SD-1,101', 'bad,2'));
  d.app.integrations = [rule, { ...rule, id: 'r2' }];
  await d.app.runCsvLink('check');
  d.app.csvLink.message = 'earlier';
  d.app.csvLink.integrationId = 'r2';
  d.app.selectCsvLinkRule();
  assert.deepEqual(outcomes(d.app), ['UNCHECKED', 'DUPLICATE', 'INVALID']);
  assert.deepEqual(plain([d.app.csvLink.basis, d.app.csvLink.message, d.app.csvLink.rows[0].jiraIssueId, d.app.csvLink.rows[0].jiraUrl]), ['', '', '', null]);
  await d.app.runCsvLink('check');
  assert.equal(d.sent.at(-1)!.url, '/api/integrations/r2/links/bulk/check');

  d.app.csvLink.integrationId = '';
  d.app.selectCsvLinkRule();
  const before = d.sent.length;
  await d.app.runCsvLink('check');
  await d.app.recheckCsvLink();
  await d.app.confirmCsvLink();
  assert.equal(d.sent.length, before, 'no rule, no request');
});

test('the report and the template are built in the browser', async () => {
  const d = await opened(csv('SD-1,101', 'bad,2'));
  d.app.downloadCsvLinkTemplate();
  await d.app.runCsvLink('check');
  d.app.downloadCsvLinkReport();
  assert.deepEqual(d.downloads.map(f => f.name), ['link-pairs-template.csv', 'link-pairs-report.csv']);
  assert.equal(await d.downloads[0].blob.text(), 'jira_key,fresh_ticket_id\r\n');
  const report = new TextDecoder('utf-8', { ignoreBOM: true }).decode(await d.downloads[1].blob.arrayBuffer());
  assert.equal(report, '\uFEFFrow,jira_key,fresh_ticket_id,result,reason\r\n2,SD-1,101,READY,\r\n'
    + '3,bad,2,INVALID,"Not a Jira issue key: ""bad"". Use a key such as SD-101."\r\n');

  d.app.openCsvLink();
  d.app.downloadCsvLinkReport();
  assert.equal(d.downloads.length, 2, 'no rows, no report');
});

test('a tile filters the rows, the table shows 100 at a time, and a new file or filter starts over', async () => {
  const d = await opened(csv(...pairs(230), 'bad,1'));
  assert.equal(d.app.csvLinkVisibleRows.length, 100);
  assert.equal(d.app.csvLinkHidden, 131);
  d.app.showMoreCsvLinkRows();
  assert.equal(d.app.csvLinkVisibleRows.length, 200);
  d.app.toggleCsvLinkFilter('INVALID');
  assert.equal(d.app.csvLink.shown, 100);
  assert.deepEqual(plain(d.app.csvLinkVisibleRows.map((row: any) => row.jiraKey)), ['bad']);
  assert.equal(d.app.csvLinkHidden, 0);
  d.app.toggleCsvLinkFilter('INVALID');
  assert.equal(d.app.csvLink.filter, '');

  // A tile that empties takes its filter with it: the table does not stay blank.
  d.app.toggleCsvLinkFilter('UNCHECKED');
  await d.app.runCsvLink('check');
  assert.equal(d.app.csvLinkVisibleRows.length, 100);
  assert.equal(d.app.csvLinkHidden, 131);

  d.app.showMoreCsvLinkRows();
  d.app.toggleCsvLinkFilter('READY');
  d.app.showMoreCsvLinkRows();
  await d.app.loadCsvLinkFile(chosen(csv('SD-1,101')).event);
  assert.deepEqual(plain([d.app.csvLink.filter, d.app.csvLink.shown, d.app.csvLink.basis]), ['', 100, '']);
});
