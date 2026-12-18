import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { Parser } from 'htmlparser2';
import { dashboardHtml as html, loadSyncApp, loadWebModule } from './helpers/dashboardHarness.js';

// The Ignored records view of the Synced issues page (JFSHD-173): listing, search, the one write (allow re-creation,
// which only deletes an ignored row), and the restoring of the old pair through the existing Link existing pair form.

type Row = Record<string, unknown>;
type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void };
const deferred = <T>(): Deferred<T> => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };

const jsonRes = (data: unknown, ok = true, status = ok ? 200 : 400) => ({ ok, status, json: async () => data });
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };

const rule = (over: Row = {}) => ({
  id: 'i1', name: 'Service desk', jiraProjectKey: 'SD', enabled: true, jiraConnectionId: 'j', freshConnectionId: 'f',
  direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', ...over,
});
const jiraRow = (over: Row = {}) => ({
  id: 'r1', integrationId: 'i1', provider: 'JIRA', connectionId: 'j', recordId: 'SD-1', jiraIssueId: '10001', counterpart: '105',
  reason: 'unlinked by an operator', createdAt: '2026-12-01T10:00:00Z', ...over,
});
const freshRow = (over: Row = {}) => ({
  id: 'r2', integrationId: 'i1', provider: 'FRESH', connectionId: 'f', recordId: '105', counterpart: 'SD-1',
  reason: 'unlinked by an operator', createdAt: '2026-12-01T10:00:00Z', ...over,
});
/** A second pair whose ids share a prefix with the first: SD-10 and #1050. */
const jiraRow10 = () => jiraRow({ id: 'r3', recordId: 'SD-10', jiraIssueId: '10010', counterpart: '1050' });
const freshRow1050 = () => freshRow({ id: 'r4', recordId: '1050', counterpart: 'SD-10' });

/**
 * A dashboard whose apiRequest answers the ignored-records routes from `db` (rule id to rows). A request can be held with
 * `hold`, and the confirmation (askConfirm) answers with `answer` or waits for `holdConfirm`.
 */
function setup(opts: { rules?: unknown[]; db?: Record<string, Row[]>; answer?: boolean } = {}) {
  const requests: Array<{ method: string; url: string }> = [];
  const confirms: Array<{ title: string; message: string; details?: string[]; confirmLabel?: string; tone?: string }> = [];
  const notices: Array<{ text: string; type: string }> = [];
  const db: Record<string, Row[]> = opts.db ?? { i1: [jiraRow(), freshRow()] };
  const holds = new Map<string, Array<Deferred<void>>>();
  const replies = new Map<string, Array<{ ok: boolean; status: number; body: unknown }>>();
  let confirmHold: Deferred<boolean> | null = null;
  const context = vm.createContext({
    localStorage: { getItem: () => 'dashboard', setItem: () => {} },
    document: { hidden: false, documentElement: { classList: { contains: () => false } } },
    window: { location: { origin: 'http://127.0.0.1:3000', assign: () => {}, replace: () => {} }, addEventListener: () => {} },
    Headers,
    URL,
    console: { ...console, error: () => {} },
    setInterval: () => {},
    clearTimeout: () => {},
  });
  const app = loadSyncApp(context);
  app.notify = (text: string, type = 'success') => notices.push({ text, type });
  app.askConfirm = async (request: any) => {
    confirms.push(request);
    if (confirmHold) return confirmHold.promise;
    return opts.answer ?? true;
  };
  app.fetchStats = async () => {};
  app.fetchLinks = async () => true;
  app.fetchIntegrations = async () => {};
  app.integrations = opts.rules ?? [rule()];
  app.connections = [{ id: 'j', name: 'Jira cloud', type: 'jira' }, { id: 'f', name: 'Freshservice', type: 'fresh' }];
  context.apiRequest = async (url: string, init: { method?: string } = {}) => {
    const method = init.method || 'GET';
    requests.push({ method, url });
    const key = method + ' ' + url;
    const gate = holds.get(key)?.shift();
    if (gate) await gate.promise;
    const reply = replies.get(key)?.shift();
    if (reply) return jsonRes(reply.body, reply.ok, reply.status);
    let m = /^\/api\/integrations\/([^/]+)\/ignored-records$/.exec(url);
    if (m && method === 'GET') {
      if (!(m[1] in db)) return jsonRes({ error: 'Integration not found' }, false, 404);
      return jsonRes({ records: plain(db[m[1]]) });
    }
    m = /^\/api\/integrations\/([^/]+)\/ignored-records\/([^/]+)$/.exec(url);
    if (m && method === 'DELETE') {
      const id = decodeURIComponent(m[2]);
      const rows = db[m[1]] || [];
      const at = rows.findIndex(r => r.id === id);
      if (at < 0) return jsonRes({ error: 'Ignored record not found' }, false, 404);
      rows.splice(at, 1);
      return jsonRes({ success: true });
    }
    if (/^\/api\/integrations\/[^/]+\/links$/.test(url) && method === 'POST') {
      return jsonRes({ link: { id: 'n1', jiraIssueKey: 'SD-1', freshTicketId: 105 }, warnings: [] }, true, 201);
    }
    throw new Error('unexpected ' + method + ' ' + url);
  };
  return {
    app, context, db, requests, confirms, notices,
    /** Holds the next request to `method url` until the returned deferred resolves. */
    hold(method: string, url: string) { const d = deferred<void>(); holds.set(method + ' ' + url, [...(holds.get(method + ' ' + url) || []), d]); return d; },
    /** Answers the next request to `method url` with this reply. */
    reply(method: string, url: string, status: number, body: unknown) { replies.set(method + ' ' + url, [...(replies.get(method + ' ' + url) || []), { ok: status < 400, status, body }]); },
    /** The next confirmations wait until the returned deferred is resolved. */
    holdConfirm() { confirmHold = deferred<boolean>(); return confirmHold; },
    mutations: () => requests.filter(r => r.method !== 'GET'),
    gets: () => requests.filter(r => r.method === 'GET').map(r => r.url),
  };
}

const LIST = (id: string) => '/api/integrations/' + id + '/ignored-records';

/** Shows the view the way the radio button does and waits for the list. */
async function enterIgnored(d: ReturnType<typeof setup>, ruleId = 'i1') {
  d.app.linksIntegrationId = ruleId;
  d.app.setLinksView('ignored');
  await settle();
}

// --- Entering the view -------------------------------------------------------------------------------------------

test('entering the view lists the rule the pairs are narrowed to', async () => {
  const d = setup({ rules: [rule(), rule({ id: 'i2', name: 'HR' })], db: { i1: [], i2: [] } });
  await enterIgnored(d, 'i2');
  assert.equal(d.app.linksView, 'ignored');
  assert.equal(d.app.ignoredIntegrationId, 'i2');
  assert.deepEqual(d.requests, [{ method: 'GET', url: LIST('i2') }]);
});

test('entering the view with exactly one rule selects it; with several rules and none narrowed nothing is requested', async () => {
  const one = setup({ db: { i1: [] } });
  one.app.setLinksView('ignored');
  await settle();
  assert.equal(one.app.ignoredIntegrationId, 'i1');
  assert.deepEqual(one.requests, [{ method: 'GET', url: LIST('i1') }]);

  const many = setup({ rules: [rule(), rule({ id: 'i2', name: 'HR' })] });
  many.app.setLinksView('ignored');
  await settle();
  assert.equal(many.app.ignoredIntegrationId, '');
  assert.deepEqual(many.requests, []);
  assert.equal(many.app.ignoredEmptyText(), 'Select a rule to list the records it does not re-create');
  assert.equal(many.app.ignoredCountText(), '');
});

test('an unchanged view is a no-op, and the pairs view drops a late answer of the hidden view', async () => {
  const d = setup();
  d.app.setLinksView('pairs');
  assert.deepEqual(d.requests, []);
  const gate = d.hold('GET', LIST('i1'));
  d.app.setLinksView('ignored');
  await settle();
  assert.equal(d.app.ignoredLoading, true);
  d.app.setLinksView('pairs');
  assert.equal(d.app.ignoredLoading, false);
  gate.resolve();
  await settle();
  assert.deepEqual(plain(d.app.ignoredRows), []);
  assert.equal(d.app.ignoredLoading, false);
});

test('selecting a rule loads its records and keeps the search and the side filter; picking none clears the list', async () => {
  const d = setup({ rules: [rule(), rule({ id: 'i2', name: 'HR' })], db: { i1: [jiraRow()], i2: [jiraRow({ id: 'x1', integrationId: 'i2' })] } });
  await enterIgnored(d, 'i1');
  d.app.ignoredQuery = 'sd';
  d.app.setIgnoredSide('JIRA');
  d.app.ignoredIntegrationId = 'i2';
  d.app.selectIgnoredRule();
  assert.deepEqual(plain(d.app.ignoredRows), []);
  await settle();
  assert.deepEqual(plain(d.app.ignoredRows.map((r: any) => r.id)), ['x1']);
  assert.equal(d.app.ignoredQuery, 'sd');
  assert.equal(d.app.ignoredSide, 'JIRA');
  d.app.ignoredIntegrationId = '';
  d.app.selectIgnoredRule();
  await settle();
  assert.deepEqual(plain(d.app.ignoredRows), []);
  assert.equal(d.app.ignoredLoading, false);
  assert.equal(d.app.ignoredEmptyText(), 'Select a rule to list the records it does not re-create');
});

// --- Listing -----------------------------------------------------------------------------------------------------

test('after an unlink both records of the pair are listed with their labels, sides, connections and reasons', async () => {
  const d = setup();
  await enterIgnored(d);
  const [jira, fresh] = d.app.ignoredRows;
  assert.equal(d.app.ignoredRecordLabel(jira), 'SD-1');
  assert.equal(d.app.ignoredRecordLabel(fresh), '#105');
  assert.equal(d.app.ignoredSideLabel(jira), 'Jira');
  assert.equal(d.app.ignoredSideLabel(fresh), 'Freshworks');
  assert.equal(d.app.ignoredCounterpartLabel(jira), '#105');
  assert.equal(d.app.ignoredCounterpartLabel(fresh), 'SD-1');
  assert.equal(d.app.ignoredCounterpartRow(jira).id, 'r2');
  assert.equal(d.app.ignoredCounterpartRow(fresh).id, 'r1');
  assert.equal(d.app.ignoredConnectionText(jira), 'Jira cloud');
  assert.equal(d.app.ignoredConnectionText(fresh), 'Freshservice');
  assert.equal(d.app.ignoredConnectionText({ ...jira, connectionId: 'gone' }), 'Unknown connection');
  assert.equal(d.app.ignoredReasonText(jira), 'Unlinked by an operator');
  assert.equal(d.app.ignoredReasonText({ ...jira, reason: undefined }), '—');
  assert.equal(d.app.ignoredCountText(), '2 ignored records');
  d.db.i1.splice(1, 1);
  d.app.ignoredIntegrationId = 'i1';
  await d.app.fetchIgnoredRecords();
  assert.equal(d.app.ignoredCountText(), '1 ignored record');
  assert.equal(d.app.ignoredCounterpartRow(d.app.ignoredRows[0]), null);
  assert.equal(d.app.ignoredCounterpartLabel({ ...jira, counterpart: undefined }), '—');
});

test('a record of another pair or rule is not reported as the counterpart', async () => {
  const d = setup({ db: { i1: [jiraRow(), freshRow({ id: 'r9', recordId: '999', counterpart: 'SD-1' })] } });
  await enterIgnored(d);
  assert.equal(d.app.ignoredCounterpartRow(d.app.ignoredRows[0]), null);
});

test('ignoredRecordMatches and ignoredFiltered: Jira key substring, ticket id prefix, side filter, empty texts', async () => {
  const d = setup({ db: { i1: [jiraRow(), freshRow(), jiraRow10(), freshRow1050()] } });
  await enterIgnored(d);
  const ids = () => plain(d.app.ignoredFiltered.map((r: any) => r.id));
  assert.deepEqual(ids(), ['r1', 'r2', 'r3', 'r4']);
  d.app.ignoredQuery = '   ';
  assert.deepEqual(ids(), ['r1', 'r2', 'r3', 'r4']);
  d.app.ignoredQuery = 'sd-1';
  assert.deepEqual(ids(), ['r1', 'r2', 'r3', 'r4'], 'a key substring matches both pairs, case-insensitive');
  d.app.ignoredQuery = 'SD-10';
  assert.deepEqual(ids(), ['r3', 'r4']);
  d.app.ignoredQuery = '#105';
  assert.deepEqual(ids(), ['r1', 'r2', 'r3', 'r4'], '#105 is a prefix of 105 and 1050');
  d.app.ignoredQuery = '105';
  assert.deepEqual(ids(), ['r1', 'r2', 'r3', 'r4']);
  d.app.ignoredQuery = '1050';
  assert.deepEqual(ids(), ['r3', 'r4']);
  d.app.ignoredQuery = '10001';
  assert.deepEqual(ids(), [], 'the Jira issue id is not searched');
  assert.equal(d.app.ignoredEmptyText(), 'No ignored record matches “10001”');
  d.app.setIgnoredSide('JIRA');
  assert.equal(d.app.ignoredEmptyText(), 'No ignored record matches “10001” on the Jira side');
  d.app.setIgnoredSide('FRESH');
  assert.equal(d.app.ignoredEmptyText(), 'No ignored record matches “10001” on the Freshworks side');
  d.app.ignoredQuery = '';
  assert.deepEqual(ids(), ['r2', 'r4']);
  d.app.setIgnoredSide('JIRA');
  assert.deepEqual(ids(), ['r1', 'r3']);
  d.app.ignoredQuery = '#1050';
  assert.deepEqual(ids(), ['r3']);
  d.app.setIgnoredSide('');
  assert.deepEqual(ids(), ['r3', 'r4']);
  assert.equal(d.app.ignoredEmptyText(), '');

  const jiraOnly = setup({ db: { i1: [freshRow()] } });
  await enterIgnored(jiraOnly);
  jiraOnly.app.setIgnoredSide('JIRA');
  assert.equal(jiraOnly.app.ignoredEmptyText(), 'No ignored Jira issues in this rule');
  const freshOnly = setup({ db: { i1: [jiraRow()] } });
  await enterIgnored(freshOnly);
  freshOnly.app.setIgnoredSide('FRESH');
  assert.equal(freshOnly.app.ignoredEmptyText(), 'No ignored Freshworks tickets in this rule');

  const none = setup({ db: { i1: [] } });
  const gate = none.hold('GET', LIST('i1'));
  none.app.linksIntegrationId = 'i1';
  none.app.setLinksView('ignored');
  await settle();
  assert.equal(none.app.ignoredEmptyText(), 'Loading...');
  gate.resolve();
  await settle();
  assert.equal(none.app.ignoredEmptyText(), 'Rule “Service desk” ignores no records');
});

test('the list failing or the rule being gone shows an error, keeps no rows and a late answer is dropped', async () => {
  const d = setup();
  d.reply('GET', LIST('i1'), 500, {});
  await enterIgnored(d);
  assert.equal(d.app.ignoredError, 'Ignored records could not be loaded');
  assert.equal(d.app.ignoredCountText(), '');
  assert.equal(d.app.ignoredLoading, false);
  await d.app.fetchIgnoredRecords();
  assert.equal(d.app.ignoredError, '');
  assert.equal(d.app.ignoredRows.length, 2);

  let refreshed = 0;
  d.app.fetchIntegrations = async () => { refreshed++; };
  d.reply('GET', LIST('i1'), 404, { error: 'Integration not found' });
  await d.app.fetchIgnoredRecords();
  assert.equal(d.app.ignoredError, 'This rule no longer exists; select another rule');
  assert.deepEqual(plain(d.app.ignoredRows), []);
  assert.equal(refreshed, 1);

  d.context.apiRequest = async () => { throw new Error('offline'); };
  await d.app.fetchIgnoredRecords();
  assert.equal(d.app.ignoredError, 'Ignored records could not be loaded');
});

// --- Allowing re-creation ------------------------------------------------------------------------------------------

test('allowing re-creation asks once, deletes only the row by its row id, then reloads the same rule', async () => {
  const d = setup({ db: { i1: [jiraRow({ id: 'r 1' }), freshRow({ id: 'r 2' })] } });
  await enterIgnored(d);
  d.requests.length = 0;
  await d.app.removeIgnoredRecord(d.app.ignoredRows[0]);
  await settle();

  assert.equal(d.confirms.length, 1);
  const q = d.confirms[0];
  assert.equal(q.title, 'Allow re-creation');
  assert.equal(q.confirmLabel, 'Allow re-creation');
  assert.equal(q.tone, 'danger');
  assert.match(q.message, /^Let rule “Service desk” create a Freshworks ticket for Jira issue SD-1 again\?/);
  assert.match(q.message, /a second copy next to its former pair #105, which stays as it is\./);
  assert.match(q.message, /Nothing is sent now: no sync runs, the old pair is not restored and no record is created in Jira or Freshworks\./);
  assert.match(q.message, /To pair SD-1 with #105 again instead, cancel and use Link existing pair on this row\./);
  assert.deepEqual(plain(q.details), ['Connection: Jira cloud', '#105 stays ignored by this rule', 'Ignored records of other rules stay as they are']);

  assert.deepEqual(d.mutations(), [{ method: 'DELETE', url: '/api/integrations/i1/ignored-records/r%201' }]);
  assert.deepEqual(d.gets(), [LIST('i1')], 'one reload of the same rule');
  assert.deepEqual(plain(d.app.ignoredRows.map((r: any) => r.id)), ['r 2'], 'the other side stays listed');
  assert.equal(d.app.ignoredBusy['r 1'], undefined);
  assert.deepEqual(plain(d.app.ignoredBusy), {});
  assert.equal(d.app.linkLastPush.tone, 'success');
  assert.equal(d.app.linkLastPush.label, 'SD-1 in rule “Service desk”');
  assert.equal(d.app.linkLastPush.text, 'No longer ignored; the rule may create a counterpart for it again');
  assert.deepEqual(d.notices, [{ text: 'SD-1 in rule “Service desk”: No longer ignored; the rule may create a counterpart for it again', type: 'success' }]);
  assert.ok(!d.requests.some(r => /\/api\/sync\/manual|\/links|\/resync/.test(r.url)), 'no sync, link or resync request');
});

test('the question names the Freshworks side of a ticket row and has no pair sentence without a former pair', async () => {
  const d = setup({ db: { i1: [freshRow({ counterpart: undefined })] } });
  await enterIgnored(d);
  await d.app.removeIgnoredRecord(d.app.ignoredRows[0]);
  const q = d.confirms[0];
  assert.match(q.message, /^Let rule “Service desk” create a Jira issue for Freshworks ticket #105 again\?/);
  assert.match(q.message, /can create a new Jira issue for it\.\n\nNothing is sent now/);
  assert.doesNotMatch(q.message, /second copy|Link existing pair/);
  assert.deepEqual(plain(q.details), ['Connection: Freshservice', 'Ignored records of other rules stay as they are']);
});

test('the question follows the direction and the on/off state of the rule', async () => {
  const oneWay = setup({ rules: [rule({ direction: 'FRESH_TO_JIRA' })] });
  await enterIgnored(oneWay);
  await oneWay.app.removeIgnoredRecord(oneWay.app.ignoredRows[0]);
  assert.match(oneWay.confirms[0].message, /This rule syncs only Freshworks to Jira, so it creates no Freshworks ticket for SD-1 unless its direction changes\./);
  assert.doesNotMatch(oneWay.confirms[0].message, /second copy/);

  const other = setup({ rules: [rule({ direction: 'FRESH_TO_JIRA' })], db: { i1: [freshRow()] } });
  await enterIgnored(other);
  await other.app.removeIgnoredRecord(other.app.ignoredRows[0]);
  assert.match(other.confirms[0].message, /a scheduled check that finds #105 changed/);
  assert.match(other.confirms[0].message, /a second copy next to its former pair SD-1/);

  const off = setup({ rules: [rule({ enabled: false })] });
  await enterIgnored(off);
  await off.app.removeIgnoredRecord(off.app.ignoredRows[0]);
  assert.match(off.confirms[0].message, /The rule is disabled; this applies once it is enabled\./);

  const on = setup();
  await enterIgnored(on);
  await on.app.removeIgnoredRecord(on.app.ignoredRows[0]);
  assert.doesNotMatch(on.confirms[0].message, /The rule is disabled/);
});

test('answering no sends nothing and changes nothing', async () => {
  const d = setup({ answer: false });
  await enterIgnored(d);
  d.app.linkLastPush = { label: 'x', tone: 'success', text: 'earlier' };
  const rows = plain(d.app.ignoredRows);
  d.requests.length = 0;
  await d.app.removeIgnoredRecord(d.app.ignoredRows[0]);
  await settle();
  assert.equal(d.confirms.length, 1);
  assert.deepEqual(d.requests, []);
  assert.deepEqual(plain(d.app.ignoredBusy), {});
  assert.deepEqual(plain(d.app.ignoredRows), rows);
  assert.equal(d.app.linkLastPush.text, 'earlier');
  assert.deepEqual(d.notices, []);
});

test('a row already removed elsewhere is reported as skipped and the list reloads', async () => {
  const d = setup();
  await enterIgnored(d);
  d.db.i1.shift();
  d.requests.length = 0;
  await d.app.removeIgnoredRecord(d.app.ignoredRows[0]);
  await settle();
  assert.equal(d.app.linkLastPush.tone, 'skipped');
  assert.equal(d.app.linkLastPush.text, 'Already removed: another tab or a link of the record lifted it meanwhile');
  assert.deepEqual(d.notices.map(n => n.type), ['info']);
  assert.deepEqual(d.gets(), [LIST('i1')]);
  assert.deepEqual(plain(d.app.ignoredRows.map((r: any) => r.id)), ['r2']);
});

test('another failure shows the server error without a reload; a missing rule reloads; a thrown error does not', async () => {
  const d = setup();
  await enterIgnored(d);
  d.requests.length = 0;
  d.reply('DELETE', LIST('i1') + '/r1', 500, { error: 'Database is locked' });
  await d.app.removeIgnoredRecord(d.app.ignoredRows[0]);
  await settle();
  assert.equal(d.app.linkLastPush.tone, 'failed');
  assert.equal(d.app.linkLastPush.text, 'Database is locked');
  assert.deepEqual(d.notices.map(n => n.type), ['error']);
  assert.deepEqual(d.gets(), [], 'no reload');
  assert.deepEqual(plain(d.app.ignoredBusy), {});

  d.reply('DELETE', LIST('i1') + '/r1', 502, {});
  await d.app.removeIgnoredRecord(d.app.ignoredRows[0]);
  assert.equal(d.app.linkLastPush.text, 'Removing failed (HTTP 502)');

  d.reply('DELETE', LIST('i1') + '/r1', 404, { error: 'Integration not found' });
  await d.app.removeIgnoredRecord(d.app.ignoredRows[0]);
  await settle();
  assert.equal(d.app.linkLastPush.tone, 'failed');
  assert.equal(d.app.linkLastPush.text, 'Integration not found');
  assert.deepEqual(d.gets(), [LIST('i1')], 'a 404 reloads');

  const base = d.context.apiRequest;
  d.context.apiRequest = async (url: string, init: { method?: string }) => {
    if (init?.method === 'DELETE') throw new Error('network down');
    return base(url, init);
  };
  d.requests.length = 0;
  await d.app.removeIgnoredRecord(d.app.ignoredRows[0]);
  await settle();
  assert.equal(d.app.linkLastPush.text, 'network down');
  assert.equal(d.app.linkLastPush.tone, 'failed');
  assert.deepEqual(d.requests, []);
  assert.deepEqual(plain(d.app.ignoredBusy), {});
});

test('a second click while the request runs sends nothing, and the busy marker is set only after the yes', async () => {
  const d = setup();
  await enterIgnored(d);
  d.requests.length = 0;
  const confirm = d.holdConfirm();
  const first = d.app.removeIgnoredRecord(d.app.ignoredRows[0]);
  await settle();
  assert.equal(d.app.ignoredRowBusy('r1'), false, 'no busy marker while the question is open');
  const gate = d.hold('DELETE', LIST('i1') + '/r1');
  confirm.resolve(true);
  await settle();
  assert.equal(d.app.ignoredRowBusy('r1'), true);
  assert.equal(d.app.ignoredRowBusy('r2'), false);
  await d.app.removeIgnoredRecord(d.app.ignoredRows[0]);
  assert.equal(d.confirms.length, 1, 'the second click does not even ask');
  gate.resolve();
  await first;
  assert.equal(d.mutations().length, 1);
  assert.equal(d.app.ignoredRowBusy('r1'), false);
});

test('leaving the page, switching the view or switching the rule while the question is open sends nothing', async () => {
  const cases: Array<[string, (d: ReturnType<typeof setup>) => void]> = [
    ['leaving the page', d => d.app.leaveLinksPage()],
    ['switching to the pairs view', d => d.app.setLinksView('pairs')],
    ['selecting another rule', d => { d.app.ignoredIntegrationId = 'i2'; d.app.selectIgnoredRule(); }],
  ];
  for (const [name, act] of cases) {
    const d = setup({ rules: [rule(), rule({ id: 'i2', name: 'HR' })], db: { i1: [jiraRow()], i2: [] } });
    await enterIgnored(d);
    const confirm = d.holdConfirm();
    const run = d.app.removeIgnoredRecord(d.app.ignoredRows[0]);
    await settle();
    assert.equal(d.confirms.length, 1, name);
    act(d);
    await settle();
    d.requests.length = 0;
    confirm.resolve(true);
    await run;
    await settle();
    assert.deepEqual(d.requests, [], name + ': nothing sent');
    assert.deepEqual(d.notices, [], name + ': nothing reported');
    assert.deepEqual(plain(d.app.ignoredBusy), {}, name);
  }
});

test('leaving the page or showing the pairs while the DELETE runs: the page left reports nothing, the hidden view is not reloaded', async () => {
  const left = setup();
  await enterIgnored(left);
  const before = left.app.linkLastPush;
  const gate = left.hold('DELETE', LIST('i1') + '/r1');
  const run = left.app.removeIgnoredRecord(left.app.ignoredRows[0]);
  await settle();
  left.app.leaveLinksPage();
  left.requests.length = 0;
  gate.resolve();
  await run;
  await settle();
  assert.deepEqual(left.notices, [], 'nothing reported after the page was left');
  assert.equal(left.app.linkLastPush, before);
  assert.deepEqual(left.requests, [], 'no reload');
  assert.deepEqual(plain(left.app.ignoredBusy), {});

  const hidden = setup();
  await enterIgnored(hidden);
  const held = hidden.hold('DELETE', LIST('i1') + '/r1');
  const pending = hidden.app.removeIgnoredRecord(hidden.app.ignoredRows[0]);
  await settle();
  hidden.app.setLinksView('pairs');
  hidden.requests.length = 0;
  held.resolve();
  await pending;
  await settle();
  assert.deepEqual(hidden.requests, [], 'the hidden view is not reloaded');
  assert.equal(hidden.notices.length, 1, 'the outcome is still reported');
  assert.equal(hidden.app.linkLastPush.tone, 'success');
});

test('a late list answer of the previous rule is dropped', async () => {
  const d = setup({ rules: [rule(), rule({ id: 'i2', name: 'HR' })], db: { i1: [jiraRow()], i2: [jiraRow({ id: 'b1', integrationId: 'i2', recordId: 'HR-1' })] } });
  const gate = d.hold('GET', LIST('i1'));
  d.app.linksIntegrationId = 'i1';
  d.app.setLinksView('ignored');
  await settle();
  d.app.ignoredIntegrationId = 'i2';
  d.app.selectIgnoredRule();
  await settle();
  assert.deepEqual(plain(d.app.ignoredRows.map((r: any) => r.id)), ['b1']);
  gate.resolve();
  await settle();
  assert.deepEqual(plain(d.app.ignoredRows.map((r: any) => r.id)), ['b1']);
  assert.equal(d.app.ignoredLoading, false);
});

test('a late list answer after leaving the page is dropped', async () => {
  const d = setup();
  const gate = d.hold('GET', LIST('i1'));
  d.app.setLinksView('ignored');
  await settle();
  d.app.leaveLinksPage();
  gate.resolve();
  await settle();
  assert.deepEqual(plain(d.app.ignoredRows), []);
  assert.equal(d.app.ignoredIntegrationId, '');
  assert.equal(d.app.ignoredLoading, false);
});

test('a late DELETE answer after a rule switch is reported but never touches the other rule\'s list', async () => {
  const d = setup({ rules: [rule(), rule({ id: 'i2', name: 'HR' })], db: { i1: [jiraRow()], i2: [jiraRow({ id: 'b1', integrationId: 'i2', recordId: 'HR-1', counterpart: '7' })] } });
  await enterIgnored(d, 'i1');
  const gate = d.hold('DELETE', LIST('i1') + '/r1');
  const run = d.app.removeIgnoredRecord(d.app.ignoredRows[0]);
  await settle();
  d.app.ignoredIntegrationId = 'i2';
  d.app.selectIgnoredRule();
  await settle();
  const rowsOfB = plain(d.app.ignoredRows);
  d.requests.length = 0;
  gate.resolve();
  await run;
  await settle();
  assert.deepEqual(d.requests, [], 'no reload');
  assert.deepEqual(plain(d.app.ignoredRows), rowsOfB);
  assert.deepEqual(d.notices.map(n => n.text), ['SD-1 in rule “Service desk”: No longer ignored; the rule may create a counterpart for it again']);
  assert.equal(d.app.linkLastPush.label, 'SD-1 in rule “Service desk”');
});

test('the same ticket number in two rules: removing one row targets only its own rule and row id', async () => {
  const d = setup({
    rules: [rule(), rule({ id: 'i2', name: 'HR' })],
    db: { i1: [freshRow({ id: 'a-1' })], i2: [freshRow({ id: 'b-1', integrationId: 'i2' })] },
  });
  await enterIgnored(d, 'i1');
  d.requests.length = 0;
  await d.app.removeIgnoredRecord(d.app.ignoredRows[0]);
  await settle();
  assert.deepEqual(d.mutations(), [{ method: 'DELETE', url: '/api/integrations/i1/ignored-records/a-1' }]);
  assert.equal(d.db.i2.length, 1);
  assert.match(d.confirms[0].message, /^Let rule “Service desk” create a Jira issue for Freshworks ticket #105/);
});

test('a moved Jira issue keeps its stored key and issue id, and the DELETE uses the row id, never the key', async () => {
  const d = setup({ db: { i1: [jiraRow({ id: 'row-9', recordId: 'OLD-1', jiraIssueId: '10001' })] } });
  await enterIgnored(d);
  const row = d.app.ignoredRows[0];
  assert.equal(d.app.ignoredRecordLabel(row), 'OLD-1');
  assert.equal(row.jiraIssueId, '10001');
  d.requests.length = 0;
  await d.app.removeIgnoredRecord(row);
  await settle();
  assert.deepEqual(d.mutations(), [{ method: 'DELETE', url: '/api/integrations/i1/ignored-records/row-9' }]);
});

// --- Link existing pair --------------------------------------------------------------------------------------------

test('Link existing pair is offered only with a former pair and a rule that has both connections', async () => {
  const d = setup({
    rules: [rule(), rule({ id: 'i2', name: 'HR', freshConnectionId: '' })],
    db: { i1: [jiraRow(), freshRow({ counterpart: undefined })], i2: [jiraRow({ id: 'x1', integrationId: 'i2' })] },
  });
  await enterIgnored(d);
  const [withPair, withoutPair] = d.app.ignoredRows;
  assert.equal(d.app.ignoredLinkOffered(withPair), true);
  assert.equal(d.app.ignoredLinkOffered(withoutPair), false);
  assert.equal(d.app.ignoredLinkOffered({ ...withPair, integrationId: 'i2' }), false, 'rule without a Freshworks connection');
  assert.equal(d.app.ignoredLinkOffered({ ...withPair, integrationId: 'gone' }), false);
  d.requests.length = 0;
  d.app.linkIgnoredPair(withoutPair);
  assert.equal(d.app.linkFormOpen, false);
});

test('linkIgnoredPair fills the form from either side and sends nothing', async () => {
  const d = setup();
  await enterIgnored(d);
  d.requests.length = 0;
  for (const row of d.app.ignoredRows) {
    d.app.linkFormOpen = false;
    d.app.linkIgnoredPair(row);
    assert.equal(d.app.linkFormOpen, true);
    assert.equal(d.app.linkForm.integrationId, 'i1');
    assert.equal(d.app.linkForm.jiraKey, 'SD-1');
    assert.equal(d.app.linkForm.freshTicketId, '105');
    assert.equal(d.app.linkForm.initialDirection, 'NONE');
    assert.equal(d.app.linkForm.pairingArtifacts, true);
    assert.equal(d.app.linkForm.error, '');
  }
  assert.deepEqual(d.requests, []);
  assert.deepEqual(d.confirms, []);
});

test('linkIgnoredPair scrolls the form into view and moves the focus to its first field', async () => {
  const d = setup();
  const scrolled: unknown[] = [];
  const focused: string[] = [];
  d.context.document.getElementById = (id: string) => (id === 'link-form' ? { scrollIntoView: (o: unknown) => scrolled.push(o) }
    : id === 'link-form-rule' ? { focus: () => focused.push(id) } : null);
  d.app.$nextTick = (fn: () => void) => { fn(); return Promise.resolve(); };
  await enterIgnored(d);
  d.app.linkIgnoredPair(d.app.ignoredRows[0]);
  assert.deepEqual(plain(scrolled), [{ block: 'nearest' }]);
  assert.deepEqual(focused, ['link-form-rule']);
});

test('linkIgnoredPair is refused while a link request runs, so that request keeps its form and its answer', async () => {
  const d = setup({ db: { i1: [jiraRow(), freshRow(), jiraRow10(), freshRow1050()] } });
  await enterIgnored(d);
  const gate = d.hold('POST', '/api/integrations/i1/links');
  d.reply('POST', '/api/integrations/i1/links', 409, { error: 'Jira issue SD-1 is already linked' });
  d.app.linkIgnoredPair(d.app.ignoredRows[0]);
  const running = d.app.submitLinkForm();
  await settle();
  const form = d.app.linkForm;
  assert.equal(form.busy, true);

  d.app.linkIgnoredPair(d.app.ignoredRows[2]);
  assert.equal(d.app.linkForm, form, 'the form of the running request is not replaced');
  assert.equal(d.app.linkForm.jiraKey, 'SD-1');
  gate.resolve();
  await running;
  assert.equal(d.app.linkForm.error, 'Jira issue SD-1 is already linked', 'the refusal is shown on the form that sent it');
  assert.equal(d.app.linkFormOpen, true);

  // Once the request has ended, the row prefills the form again.
  d.app.linkIgnoredPair(d.app.ignoredRows[2]);
  assert.equal(d.app.linkForm.jiraKey, 'SD-10');
  assert.equal(d.app.linkForm.freshTicketId, '1050');
});

test('the question suggests Link existing pair only where the row offers it', async () => {
  // A rule without a Freshworks connection (set to none) keeps its Jira rows with their former pair.
  const d = setup({ rules: [rule({ freshConnectionId: '', enabled: false })], db: { i1: [jiraRow()] } });
  await enterIgnored(d);
  assert.equal(d.app.ignoredLinkOffered(d.app.ignoredRows[0]), false);
  await d.app.removeIgnoredRecord(d.app.ignoredRows[0]);
  assert.match(d.confirms[0].message, /a second copy next to its former pair #105/);
  assert.doesNotMatch(d.confirms[0].message, /Link existing pair/);
});

test('a successful link in the ignored view reloads the ignored records; in the pairs view it does not', async () => {
  const d = setup();
  await enterIgnored(d);
  d.app.linkIgnoredPair(d.app.ignoredRows[0]);
  d.requests.length = 0;
  await d.app.submitLinkForm();
  await settle();
  assert.deepEqual(d.requests.map(r => r.method + ' ' + r.url), ['POST /api/integrations/i1/links', 'GET ' + LIST('i1')]);

  const pairs = setup();
  pairs.app.openLinkForm();
  Object.assign(pairs.app.linkForm, { integrationId: 'i1', jiraKey: 'SD-1', freshTicketId: '105' });
  await pairs.app.submitLinkForm();
  await settle();
  assert.deepEqual(pairs.requests.map(r => r.method + ' ' + r.url), ['POST /api/integrations/i1/links']);
});

// --- Entering and leaving the page ---------------------------------------------------------------------------------

test('opening a rule or a record from the ignored view switches back to the pairs', async () => {
  const d = setup();
  d.app.tab = 'links';
  await enterIgnored(d);
  d.app.openLinksForRecord('i1', 'SD-1');
  assert.equal(d.app.linksView, 'pairs');
  assert.equal(d.app.linksQuery, 'SD-1');
  assert.equal(d.app.linksIntegrationId, 'i1');
  await enterIgnored(d);
  assert.equal(d.app.linksView, 'ignored');
  d.app.openLinksForRule('i1');
  assert.equal(d.app.linksView, 'pairs');
  await enterIgnored(d);
  d.app.openLinksForPair({ id: 'l1', integrationId: 'i1', jiraIssueKey: 'SD-1', freshTicketId: 105 });
  assert.equal(d.app.linksView, 'pairs');
});

test('opening the page shows the pairs and resets the ignored view; leaving drops a late answer', async () => {
  const d = setup();
  await enterIgnored(d);
  d.app.ignoredQuery = 'sd';
  d.app.setIgnoredSide('FRESH');
  d.app.ignoredBusy = { r1: true };
  d.app.openLinksPage();
  assert.equal(d.app.linksView, 'pairs');
  assert.equal(d.app.ignoredIntegrationId, '');
  assert.deepEqual(plain(d.app.ignoredRows), []);
  assert.equal(d.app.ignoredQuery, '');
  assert.equal(d.app.ignoredSide, '');
  assert.deepEqual(plain(d.app.ignoredBusy), {});
  assert.equal(d.app.ignoredError, '');

  d.app.linksIntegrationId = 'i1';
  const gate = d.hold('GET', LIST('i1'));
  d.app.setLinksView('ignored');
  await settle();
  d.app.leaveLinksPage();
  gate.resolve();
  await settle();
  assert.deepEqual(plain(d.app.ignoredRows), []);
});

// --- Markup --------------------------------------------------------------------------------------------------------

test('the markup of the Ignored records view binds only members the dashboard has and keys its rows by id', () => {
  const start = html.indexOf('id="links-page"');
  const end = html.indexOf('TAB: QUEUE', start);
  assert.ok(start > 0 && end > start);
  const block = html.slice(start, end);
  const context = vm.createContext({
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { documentElement: { classList: { contains: () => false } } },
    window: { addEventListener: () => {} },
    console,
    setInterval: () => {},
  });
  const app = loadSyncApp(context);
  const used = new Set(block.match(/\b(?:ignored[A-Z]\w*|linksView|setLinksView|setIgnoredSide|selectIgnoredRule|fetchIgnoredRecords|removeIgnoredRecord|linkIgnoredPair|formatDate|getIntegrationName)\b/g));
  assert.ok(used.has('ignoredFiltered') && used.has('removeIgnoredRecord') && used.has('setLinksView') && used.has('linkIgnoredPair'));
  for (const name of used) assert.ok(name in app, `${name} is a member of the dashboard`);

  const found: { rowKey?: string; optionSelected?: string; optionValue?: string; rowTemplates: number; regions: string[]; radiogroups: string[] } = { rowTemplates: 0, regions: [], radiogroups: [] };
  const stack: string[] = [];
  const parser = new Parser({
    onopentag(name, attrs) {
      stack.push(name);
      if (name === 'template' && attrs['x-for'] === 'row in ignoredFiltered') { found.rowTemplates++; found.rowKey = attrs[':key']; }
      if (name === 'option' && attrs['x-text']?.includes('jiraProjectKey') && attrs[':value'] === 'item.id') {
        found.optionSelected = attrs[':selected'];
        found.optionValue = attrs[':value'];
      }
      if (attrs.role === 'region') found.regions.push(attrs['aria-label']);
      if (attrs.role === 'radiogroup') found.radiogroups.push(attrs['aria-label']);
    },
    onclosetag() { stack.pop(); },
  }, { decodeEntities: true });
  parser.write(block);
  parser.end();
  assert.equal(found.rowTemplates, 1);
  assert.equal(found.rowKey, 'row.id');
  assert.equal(found.optionValue, 'item.id');
  assert.equal(found.optionSelected, 'item.id === ignoredIntegrationId');
  assert.ok(found.regions.includes('Ignored records') && found.regions.includes('Synced issues'));
  assert.ok(found.radiogroups.includes('Synced issues view') && found.radiogroups.includes('Ignored records side'));
});

test('the ignored markup has the rule select, the search box and no inline handler, style or confirm()', () => {
  const start = html.indexOf('id="links-page"');
  const block = html.slice(start, html.indexOf('TAB: QUEUE', start));
  assert.match(block, /<select id="ignored-rule" x-model="ignoredIntegrationId" @change="selectIgnoredRule\(\)"/);
  assert.match(block, /<label for="ignored-rule"/);
  assert.match(block, /<input id="ignored-search" type="search" x-model="ignoredQuery"/);
  assert.match(block, /<label for="ignored-search"/);
  assert.doesNotMatch(block, /\sstyle=|\sonclick=|confirm\(/);
});

test('ignoredRecordMatches is exported for the search and treats a missing counterpart as empty', () => {
  const { ignoredRecordMatches } = loadWebModule('src/web/parts/ignoredRecords.ts');
  assert.equal(ignoredRecordMatches(jiraRow({ counterpart: undefined }), '105'), false);
  assert.equal(ignoredRecordMatches(freshRow({ counterpart: undefined }), 'SD'), false);
  assert.equal(ignoredRecordMatches(freshRow({ counterpart: undefined }), '#10'), true);
  assert.equal(ignoredRecordMatches(jiraRow(), ''), true);
  assert.equal(ignoredRecordMatches(jiraRow(), 'sd'), true);
  assert.equal(ignoredRecordMatches(jiraRow(), '5'), false, 'a ticket id is matched by prefix only');
});
