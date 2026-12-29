import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { AppDatabase } from '../db/database.js';
import { FreshClient } from '../services/freshservice/freshClient.js';
import { CreationScanIncompleteError, createWithRecovery, findFreshCreationMarker, guardPendingCreationTarget } from '../services/sync/creationRecovery.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { descriptionToAdf } from '../services/jira/adfHelper.js';
import { saveConnectedIntegration } from './helpers/connections.js';
import { freshAnswer, freshdeskListed, freshdeskTicket } from './helpers/freshResponses.js';

for (const direction of ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] as const) {
  test(`${direction}: engine does not create a duplicate when target is polled first`, async () => {
    const intents = new AppDatabase(':memory:');
    const intent = intents.beginCreationIntent(direction, 'original', 'rule', '');
    let posts = 0;
    const rule: any = { id: 'rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', fieldMappings: [] };
    const db: any = {
      getCreationIntentByMarker: intents.getCreationIntentByMarker.bind(intents),
      getFreshConnectionConfig: () => ({}), getJiraConnectionConfig: () => ({}), isRecordIgnored: () => false, getAllIntegrations: () => [rule],
      getSyncLinkByFreshId: () => null, rekeyMovedJiraIssue: () => null, getSyncLinkByJiraKey: () => null, addLog: () => {}
    };
    const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
    engine.getClients = () => ({ jiraClient: { createIssue: async () => { posts++; } }, freshClient: { createTicket: async () => { posts++; } } });
    try {
      if (direction === 'JIRA_TO_FRESH') {
        await assert.rejects(engine.handleFreshEvent({ ticket: { id: 42, subject: 'target', description: `<p>${intent.marker}</p>`, status: 2, priority: 2, responder_id: null } }), /Unlinked target/);
      } else {
        await assert.rejects(engine.handleJiraEvent({ issue: { key: 'P-1', id: '1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'target', description: descriptionToAdf(`<p>${intent.marker}</p>`), status: { name: 'Open' }, priority: { name: 'Medium' }, assignee: null } } }), /Unlinked target/);
      }
      assert.equal(posts, 0);
    } finally { intents.close(); }
  });
  test(`${direction}: opposite polling defers an unlinked target after response loss`, () => {
    const db = new AppDatabase(':memory:');
    try {
      const intent = db.beginCreationIntent(direction, 'source', 'rule', '');
      const opposite = direction === 'JIRA_TO_FRESH' ? 'FRESH_TO_JIRA' : 'JIRA_TO_FRESH';
      assert.throws(() => guardPendingCreationTarget(db, opposite, `body ${intent.marker}`), /Unlinked target carries creation intent/);
      assert.doesNotThrow(() => guardPendingCreationTarget(db, opposite, `body syncintent${'f'.repeat(32)}`));
    } finally { db.close(); }
  });
  for (const status of [400, 405, 413, 429, 500]) {
    test(`${direction}: HTTP ${status} ${status === 500 ? 'stays uncertain' : 'permits retry'}`, async () => {
      const db = new AppDatabase(':memory:');
      let posts = 0;
      const options = { db, direction, sourceId: 'source', sourceConnectionId: '', integrationId: 'rule', valid: (value: any) => Boolean(value?.id),
        create: async () => { if (++posts === 1) throw Object.assign(new Error('provider failure'), { response: { status } }); return { id: 1 }; },
        find: async () => [] };
      try {
        await assert.rejects(createWithRecovery(options), /provider failure/);
        assert.equal(db.getCreationIntent(direction, 'source', '')?.rejected, status !== 500);
        if (status === 500) {
          await assert.rejects(createWithRecovery(options), /outcome unknown/);
          assert.equal(posts, 1);
        } else {
          assert.deepEqual(await createWithRecovery(options), { id: 1 });
          assert.equal(posts, 2);
        }
      } finally { db.close(); }
    });
  }
  test(`${direction}: local pre-flight { status: 400 } rejects intent and permits retry`, async () => {
    const db = new AppDatabase(':memory:');
    let attempts = 0;
    const options = {
      db,
      direction,
      sourceId: 'preflight-source',
      sourceConnectionId: '',
      integrationId: 'rule',
      valid: (value: any) => Boolean(value?.id),
      create: async () => {
        if (++attempts === 1) throw Object.assign(new Error('local pre-flight validation'), { status: 400 });
        return { id: 99 };
      },
      find: async () => []
    };
    try {
      await assert.rejects(createWithRecovery(options), /local pre-flight validation/);
      assert.equal(db.getCreationIntent(direction, 'preflight-source', '')?.rejected, true);
      assert.deepEqual(await createWithRecovery(options), { id: 99 });
      assert.equal(attempts, 2);
    } finally { db.close(); }
  });
  test(`${direction}: accepted create with lost response recovers after database restart`, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creation-recovery-'));
    const file = path.join(dir, 'sync.db');
    let db = new AppDatabase(file);
    let posts = 0;
    let marker = '';
    const expected = direction === 'JIRA_TO_FRESH' ? { id: 123 } : { id: '123', key: 'TEST-123' };
    const options = () => ({ db, direction, sourceId: 'source-1', sourceConnectionId: '', integrationId: 'rule-1',
      valid: (result: any) => Boolean(result?.id),
      create: async (value: string) => { marker = value; posts++; throw new Error('response lost'); },
      find: async (value: string) => { assert.equal(value, marker); return [expected]; }
    });
    try {
      await assert.rejects(createWithRecovery(options()), /response lost/);
      db.close();
      db = new AppDatabase(file);
      assert.deepEqual(await createWithRecovery(options()), expected);
      assert.deepEqual(await createWithRecovery(options()), expected);
      assert.equal(posts, 1);
    } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test(`${direction}: durable response recovers after local link write crash`, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creation-recovery-'));
    const file = path.join(dir, 'sync.db');
    let db = new AppDatabase(file);
    let posts = 0;
    const options = () => ({ db, direction, sourceId: 'source-1', sourceConnectionId: '', integrationId: 'rule-1', valid: (r: any) => Boolean(r?.id),
      create: async () => { posts++; return { id: 1 }; }, find: async () => { throw new Error('unexpected lookup'); } });
    try {
      await createWithRecovery(options());
      db.close();
      db = new AppDatabase(file);
      assert.deepEqual(await createWithRecovery(options()), { id: 1 });
      assert.equal(posts, 1);
    } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
}

test('uncertain outcomes never repost on empty, duplicate or failed lookup', async () => {
  const db = new AppDatabase(':memory:');
  let posts = 0;
  const base = { db, direction: 'FRESH_TO_JIRA' as const, sourceId: '1', sourceConnectionId: '', integrationId: 'i', valid: (r: any) => Boolean(r?.id),
    create: async () => { posts++; throw new Error('timeout'); } };
  try {
    await assert.rejects(createWithRecovery(base));
    await assert.rejects(createWithRecovery({ ...base, find: async () => [] }), /outcome unknown/);
    await assert.rejects(createWithRecovery({ ...base, find: async () => [{ id: 1 }, { id: 2 }] }), /outcome unknown/);
    await assert.rejects(createWithRecovery({ ...base, find: async () => { throw new Error('offline'); } }), /lookup failed/);
    assert.equal(posts, 1);
  } finally { db.close(); }
});

test('Freshworks scan hydrates and checks exact marker; lookup errors propagate', async () => {
  const marker = `syncintent${'a'.repeat(32)}`;
  const client: any = { getUpdatedTickets: async () => [{ id: 5 }], getTicket: async () => ({ id: 5, description: `<p>${marker}</p>` }) };
  assert.deepEqual(await findFreshCreationMarker(client, marker, new Date().toISOString()), [{ id: 5, description: `<p>${marker}</p>` }]);
  client.getTicket = async () => { throw new Error('offline'); };
  await assert.rejects(findFreshCreationMarker(client, marker, new Date().toISOString()), /offline/);
});

test('Freshworks scan tolerates a ticket repeated on the next page and rejects invalid ids', async () => {
  const marker = `syncintent${'b'.repeat(32)}`;
  const pages = [Array.from({ length: 30 }, (_, i) => ({ id: i + 1 })), [{ id: 5 }, { id: 31 }]];
  const hydrated: number[] = [];
  const client: any = { getUpdatedTickets: async (_: string, page: number) => pages[page - 1],
    getTicket: async (id: number) => { hydrated.push(id); return { id, description: id === 5 ? `<p>${marker}</p>` : 'x' }; } };
  assert.deepEqual(await findFreshCreationMarker(client, marker, new Date().toISOString()), [{ id: 5, description: `<p>${marker}</p>` }]);
  assert.equal(hydrated.filter(id => id === 5).length, 1);
  client.getUpdatedTickets = async () => [{ id: 'abc' }];
  await assert.rejects(findFreshCreationMarker(client, marker, new Date().toISOString()), /Invalid Freshworks ticket in creation scan/);
});

test('Freshworks scan without bounds still allows 100 pages; bounds stop it with an incomplete-scan error', async () => {
  const marker = `syncintent${'c'.repeat(32)}`;
  let calls = 0;
  let args: unknown[][] = [];
  const client: any = { getUpdatedTickets: async (...call: unknown[]) => {
    calls++;
    args.push(call);
    const page = call[1] as number;
    return Array.from({ length: 30 }, (_, i) => ({ id: page * 100 + i, description: 'x' }));
  }, getTicket: async () => { throw new Error('unexpected hydration'); } };
  await assert.rejects(findFreshCreationMarker(client, marker, new Date().toISOString()),
    (err: Error) => !(err instanceof CreationScanIncompleteError) && err.message === 'Freshworks creation scan exceeded 100 pages');
  assert.equal(calls, 100);
  // The default scan (creation recovery) keeps the polling request: no ordering option (and no workspace without one).
  assert.ok(args.every(call => !('orderBy' in ((call[2] as object | undefined) ?? {}))));

  calls = 0;
  args = [];
  await assert.rejects(findFreshCreationMarker(client, marker, new Date().toISOString(), { maxPages: 3 }),
    (err: Error) => err instanceof CreationScanIncompleteError && /more than 3 pages/.test(err.message));
  assert.equal(calls, 3);
  // A bounded scan lists by creation time, so a ticket updated during the scan keeps its place.
  assert.deepEqual(args.map(call => [call[1], call[2]]), [1, 2, 3].map(page => [page, { orderBy: 'created_at', workspaceId: undefined, includeDescription: true }]));

  // The deadline is checked before every provider call, hydration included.
  let clock = 1_000;
  const hydrating: any = { getUpdatedTickets: async () => [{ id: 1 }, { id: 2 }],
    getTicket: async (id: number) => { clock += 600; return { id, description: 'x' }; } };
  await assert.rejects(findFreshCreationMarker(hydrating, marker, new Date().toISOString(), { deadline: 1_500, now: () => clock }),
    (err: Error) => err instanceof CreationScanIncompleteError && /ran out of time/.test(err.message));
  assert.equal(clock, 1_600);
  // A bounded scan returns at its first match: a later page limit, deadline or provider error cannot discard it.
  for (const later of ['pages', 'deadline', 'error'] as const) {
    let listed = 0;
    let hydrated = 0;
    let time = 0;
    const found: any = {
      getUpdatedTickets: async () => {
        listed++;
        if (later === 'error' && listed > 1) throw Object.assign(new Error('rate limited'), { response: { status: 429 } });
        return Array.from({ length: 30 }, (_, i) => ({ id: listed * 100 + i }));
      },
      getTicket: async (id: number) => { hydrated++; time += later === 'deadline' ? 1_000 : 0; return { id, description: id === 105 ? `<p>${marker}</p>` : 'x' }; }
    };
    assert.deepEqual(await findFreshCreationMarker(found, marker, new Date().toISOString(),
      { maxPages: later === 'pages' ? 1 : 10, deadline: 5_500, now: () => time }), [{ id: 105, description: `<p>${marker}</p>` }], later);
    assert.equal(listed, 1, later);
    assert.equal(hydrated, 6, later);
  }
  // A scan that ends within its bounds returns its matches.
  const short: any = { getUpdatedTickets: async () => [{ id: 7, description: `<p>${marker}</p>` }], getTicket: async () => ({}) };
  assert.deepEqual(await findFreshCreationMarker(short, marker, new Date().toISOString(), { maxPages: 1, deadline: Date.now() + 60_000 }),
    [{ id: 7, description: `<p>${marker}</p>` }]);
});

test('Freshworks scan reads the descriptions with the listing on both products and returns a recovered ticket whole (JFSHD-197)', async () => {
  const marker = `syncintent${'e'.repeat(32)}`;
  for (const platform of ['freshdesk', 'freshservice'] as const) {
    const tickets = Array.from({ length: 35 }, (_, i) => freshdeskTicket({ id: i + 1, ...(i === 32 ? { description: `<div>Fresh body</div><p>${marker}</p>` } : {}) }));
    const client = new FreshClient({ domain: `https://it.${platform}.com`, apiKey: 'key', platform } as any);
    const requests: Array<{ url: string; params: any }> = [];
    (client as any).client = { get: async (url: string, { params }: { params: any }) => {
      requests.push({ url, params });
      if (url !== '/api/v2/tickets') return freshAnswer(platform, 'ticket', tickets.find(ticket => url === `/api/v2/tickets/${ticket.id}`));
      // A Freshservice listing always holds the description; its reference names no such `include` value.
      const described = platform === 'freshservice' || params.include === 'description';
      return freshAnswer(platform, 'tickets', tickets.slice((params.page - 1) * params.per_page, params.page * params.per_page)
        .map(ticket => ({ ...freshdeskListed(ticket), ...(described ? { description: ticket.description, description_text: ticket.description_text } : {}) })));
    } };
    for (const bounds of [undefined, { maxPages: 10 }]) {
      requests.length = 0;
      const found = await findFreshCreationMarker(client, marker, new Date().toISOString(), bounds);
      assert.deepEqual(found.map(ticket => ticket.id), [33], platform);
      // The recovery stores the match as the created record and builds the baseline from it, so a listing row will not do.
      if (!bounds) assert.deepEqual(found, [tickets[32]], platform);
      const listing = platform === 'freshdesk' ? 'description' : undefined;
      const single = platform === 'freshdesk' ? undefined : 'tags';
      assert.deepEqual(requests.map(({ url, params }) => [url, params.page, params.include]), [
        ['/api/v2/tickets', 1, listing], ['/api/v2/tickets', 2, listing], ...(bounds ? [] : [['/api/v2/tickets/33', undefined, single]])
      ], platform);
      // Without a match, one read of the ticket with the longest description shows that the listing cuts none.
      requests.length = 0;
      assert.deepEqual(await findFreshCreationMarker(client, `syncintent${'0'.repeat(32)}`, new Date().toISOString(), bounds), [], platform);
      assert.deepEqual(requests.map(({ url }) => url), ['/api/v2/tickets', '/api/v2/tickets', '/api/v2/tickets/33'], platform);
    }
  }
});

test('Freshworks scan finds a marker at the end of a description that the listing cuts (JFSHD-197)', async () => {
  const marker = `syncintent${'f'.repeat(32)}`;
  const text = (length: number) => 'x'.repeat(length);
  // The cut tickets 2, 3 and 4 are on the first page, so the check covers the whole scan and not its last page.
  const cut: Record<number, string> = { 2: text(400), 3: `${text(250)}<p>${marker}</p>`, 4: `${text(260)}<p>${marker}</p>` };
  const pages = [Array.from({ length: 30 }, (_, i) => ({ id: i + 1, description: cut[i + 1] ?? text(10) })),
    [{ id: 31, description: text(50) }, { id: 32, description: text(40) }]];
  let reads: number[] = [];
  const client: any = {
    getUpdatedTickets: async (_since: string, page: number) => pages[page - 1].map(ticket => ({ ...ticket, description: ticket.description.slice(0, 200) })),
    getTicket: async (id: number) => { reads.push(id); return pages.flat().find(ticket => ticket.id === id); }
  };
  const scan = async (sought: string, bounds?: { maxPages: number }) => {
    reads = [];
    return (await findFreshCreationMarker(client, sought, new Date().toISOString(), bounds)).map(ticket => ticket.id);
  };
  // The recovery accepts only a unique match, so it gets every ticket with the marker; one is enough to refuse a reject.
  assert.deepEqual(await scan(marker), [3, 4]);
  assert.deepEqual(reads, [2, 3, 4, 31]);
  assert.deepEqual(await scan(marker, { maxPages: 10 }), [3]);
  assert.deepEqual(reads, [2, 3]);
  // The cut tickets are read, longest row first, until ticket 31 is whole; the shorter ones are whole as well.
  for (const bounds of [undefined, { maxPages: 10 }]) {
    assert.deepEqual(await scan(`syncintent${'0'.repeat(32)}`, bounds), []);
    assert.deepEqual(reads, [2, 3, 4, 31]);
  }
  // The check obeys the deadline: a scan that cannot finish it is incomplete, never clean.
  await assert.rejects(findFreshCreationMarker(client, marker, new Date().toISOString(), { deadline: 2, now: (() => { let calls = 0; return () => calls++; })() }),
    CreationScanIncompleteError);
});

test('a bounded Freshworks scan returns a listed marker without reading any other ticket first (JFSHD-197)', async () => {
  const marker = `syncintent${'9'.repeat(32)}`;
  // Longer descriptions without the marker, before it on the same page and on the page before.
  const pages = [Array.from({ length: 30 }, (_, i) => ({ id: i + 1, description: 'x'.repeat(500) })),
    [{ id: 31, description: 'x'.repeat(900) }, { id: 32, description: `<p>${marker}</p>` }]];
  const client: any = { getUpdatedTickets: async (_since: string, page: number) => pages[page - 1],
    getTicket: async () => { throw Object.assign(new Error('deleted meanwhile'), { response: { status: 404 } }); } };
  assert.deepEqual(await findFreshCreationMarker(client, marker, new Date().toISOString(), { maxPages: 10 }), [pages[1][1]]);
});

test('Freshworks scan lists the workspace it is given, bounded or not, and none without one (JFSHD-190)', async () => {
  const marker = `syncintent${'d'.repeat(32)}`;
  const options: unknown[] = [];
  const client: any = { getUpdatedTickets: async (_since: string, _page: number, listing: unknown) => { options.push(listing); return [{ id: 5, description: `<p>${marker}</p>` }]; },
    getTicket: async (id: number) => ({ id, description: `<p>${marker}</p>` }) };
  const createdAt = new Date().toISOString();
  await findFreshCreationMarker(client, marker, createdAt, undefined, 3);
  await findFreshCreationMarker(client, marker, createdAt, { maxPages: 2 }, 3);
  await findFreshCreationMarker(client, marker, createdAt);
  assert.deepEqual(options, [{ workspaceId: 3 }, { orderBy: 'created_at', workspaceId: 3 }, { workspaceId: undefined }].map(listing => ({ ...listing, includeDescription: true })));
});

test('reopening a rejected creation intent restarts its creation time and keeps its marker', async () => {
  const db = new AppDatabase(':memory:');
  try {
    const intent = db.beginCreationIntent('JIRA_TO_FRESH', 'P-5', 'rule', 'jira-conn');
    (db as any).db.prepare("UPDATE creation_intents SET created_at = '2020-01-01 00:00:00'").run();
    db.setCreationIntentRejected('JIRA_TO_FRESH', 'P-5', true, 'jira-conn');
    assert.equal(db.getCreationIntent('JIRA_TO_FRESH', 'P-5', 'jira-conn')!.createdAt, '2020-01-01T00:00:00Z');
    let createdAtDuringCreate = '';
    let markerUsed = '';
    await createWithRecovery({ db, direction: 'JIRA_TO_FRESH', sourceId: 'P-5', sourceConnectionId: 'jira-conn', integrationId: 'rule',
      valid: (value: any) => Boolean(value?.id),
      create: async (marker: string) => {
        markerUsed = marker;
        createdAtDuringCreate = db.getCreationIntent('JIRA_TO_FRESH', 'P-5', 'jira-conn')!.createdAt;
        return { id: 9 };
      } });
    assert.equal(markerUsed, intent.marker);
    // Same format as the INSERT default (SQLite CURRENT_TIMESTAMP), now instead of 2020.
    assert.match(createdAtDuringCreate, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    assert.ok(Math.abs(Date.parse(createdAtDuringCreate) - Date.now()) < 60_000);
    const stored = db.getCreationIntent('JIRA_TO_FRESH', 'P-5', 'jira-conn')!;
    assert.equal(stored.marker, intent.marker);
    assert.equal(stored.rejected, false);
    assert.equal(stored.remoteResult.id, 9);
    assert.equal(stored.createdAt, createdAtDuringCreate);
  } finally { db.close(); }
});

test('upgrade quarantines identifiable in-flight legacy work but not unattempted or malformed jobs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'creation-upgrade-'));
  const file = path.join(dir, 'sync.db');
  const original = new AppDatabase(file);
  original.close();
  const raw = new Database(file);
  raw.exec("DROP TABLE creation_intents; DELETE FROM settings WHERE key = 'creation_intents_migrated'");
  const insert = raw.prepare('INSERT INTO queue_jobs (id, type, payload, status, attempts) VALUES (?, ?, ?, ?, ?)');
  insert.run('1', 'POLL_SYNC', JSON.stringify({ integrationId: 'rule', direction: 'JIRA_TO_FRESH', jiraKey: 'P-1' }), 'PROCESSING', 0);
  insert.run('2', 'POLL_SYNC', JSON.stringify({ integrationId: 'rule', direction: 'FRESH_TO_JIRA', freshTicketId: 7 }), 'PENDING', 1);
  insert.run('3', 'POLL_SYNC', JSON.stringify({ integrationId: 'rule', direction: 'JIRA_TO_FRESH', jiraKey: 'P-3' }), 'PENDING', 0);
  insert.run('4', 'POLL_SYNC', '{', 'PROCESSING', 0);
  raw.close();
  const upgraded = new AppDatabase(file);
  try {
    // The integration has no connections, so the quarantined intents carry the legacy '' connection.
    assert.ok(upgraded.getCreationIntent('JIRA_TO_FRESH', 'P-1', ''));
    assert.ok(upgraded.getCreationIntent('FRESH_TO_JIRA', '7', ''));
    assert.equal(upgraded.getCreationIntent('JIRA_TO_FRESH', 'P-3', ''), null);
    assert.equal(upgraded.listCreationIntents().length, 2);
  } finally { upgraded.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('recovered ticket applies newer Jira fields before reverse polling can overwrite them', async () => {
  const intents = new AppDatabase(':memory:');
  const rule: any = { id: 'rule', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [], pairingCommentEnabled: false };
  const ids = saveConnectedIntegration(intents, { ...rule, name: 'Rule' });
  let link: any = null;
  let target: any;
  let posts = 0;
  const queued: any[] = [];
  const db: any = {
    getCreationIntent: intents.getCreationIntent.bind(intents), beginCreationIntent: intents.beginCreationIntent.bind(intents),
    setCreationIntentResult: intents.setCreationIntentResult.bind(intents), setCreationIntentRejected: intents.setCreationIntentRejected.bind(intents),
    getCreationIntentByMarker: intents.getCreationIntentByMarker.bind(intents),
    getJiraConnectionConfig: () => ({}), getFreshConnectionConfig: () => ({}), isRecordIgnored: () => false, getAllIntegrations: () => [rule], getIntegration: () => rule,
    rekeyMovedJiraIssue: () => null, getSyncLinkByJiraKey: () => link, getSyncLinkByFreshId: () => link, saveSyncLink: (value: any) => { link = structuredClone(value); },
    enqueuePollingEntities: (...args: any[]) => queued.push(args), addLog: () => {}
  };
  const issue: any = { id: '1', key: 'P-1', fields: { project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'old', description: descriptionToAdf('<p>body</p>'), status: { name: 'Open' }, priority: { name: 'Medium' }, assignee: null, updated: '2026-01-01T00:00:00Z' } };
  const fresh: any = {
    createTicket: async (value: any) => { posts++; target = { id: 42, subject: value.subject, description: value.description, status: value.status, priority: value.priority, responder_id: null, updated_at: '2026-01-01T00:00:01Z' }; throw new Error('lost response'); },
    getUpdatedTickets: async () => [target], getTicket: async () => target,
    updateTicket: async (_id: number, fields: any) => { target = { ...target, ...fields }; }
  };
  const jira: any = {};
  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.getClients = () => ({ jiraClient: jira, freshClient: fresh, ...ids });
  try {
    await assert.rejects(engine.handleJiraEvent({ issue }), /lost response/);
    issue.fields.summary = 'new';
    issue.fields.updated = '2026-01-01T00:00:02Z';
    await engine.handleJiraEvent({ issue });
    assert.equal(posts, 1);
    assert.equal(target.subject, 'old');
    assert.equal(queued.length, 1);
    await assert.rejects(engine.handleFreshEvent({ ticket: target }), /awaiting Jira creation recovery/);
    await engine.handleJiraEvent({ issue });
    assert.equal(target.subject, 'new');
    assert.equal(link.metadata.pendingCreationRecovery, undefined);
  } finally { intents.close(); }
});

test('FreshClient.createTicket local pre-flight { status: 400 } rejects creation_intents so retry succeeds once fixed', async () => {
  const db = new AppDatabase(':memory:');
  try {
    let client = new FreshClient({ platform: 'freshservice', domain: 'test.freshservice.com', apiKey: 'key' });
    const run = () => createWithRecovery({
      db,
      direction: 'JIRA_TO_FRESH',
      sourceId: 'P-99',
      sourceConnectionId: '',
      integrationId: 'rule',
      valid: (t: any) => Number.isSafeInteger(Number(t?.id)) && Number(t.id) > 0,
      find: async () => [],
      create: (marker: string) => client.createTicket({ subject: 'Test', description: `<p>body</p><p>${marker}</p>` })
    });

    await assert.rejects(run(), /service agent ID is not configured/i);
    assert.equal(db.getCreationIntent('JIRA_TO_FRESH', 'P-99', '')?.rejected, true);

    client = new FreshClient({ platform: 'freshservice', domain: 'test.freshservice.com', apiKey: 'key', serviceAgentId: 77 });
    (client as any).client = { post: async (_url: string, payload: any) => ({ data: { ticket: { id: 501, subject: payload.subject } } }) };
    const created = await run();
    assert.equal(created.id, 501);
    assert.equal(db.getCreationIntent('JIRA_TO_FRESH', 'P-99', '')?.rejected, false);
  } finally { db.close(); }
});

for (const editBeforeRecovery of [false, true]) {
  test(`FRESH_TO_JIRA recovered creation keeps jiraSnapshot unset and repairs status, fields, and images on LAST_WINS follow-up (edited before recovery: ${editBeforeRecovery})`, async () => {
    const db = new AppDatabase(':memory:');
    const rule: any = {
      id: 'rule',
      name: 'Rule',
      enabled: true,
      jiraProjectKey: 'P',
      jiraIssueType: 'Task',
      direction: 'BIDIRECTIONAL',
      conflictResolution: 'LAST_WINS',
      statusMappings: [{ jiraStatus: 'In Progress', freshStatus: 3 }],
      priorityMappings: [],
      userSync: { autoMapByEmail: false, userMappings: [] },
      fieldMappings: [{ freshField: 'custom_fields.tier', jiraField: 'customfield_1', direction: 'BIDIRECTIONAL' }],
      issueLinking: { syncRemoteLinks: false },
      subtaskSync: { enabled: false },
      syncComments: false,
      syncInternalNotes: false,
      syncAttachments: false,
      syncInlineImages: true,
      pairingCommentEnabled: false
    };
    const ids = saveConnectedIntegration(db, rule);
    const queued: any[] = [];
    const originalEnqueue = db.enqueuePollingEntities.bind(db);
    db.enqueuePollingEntities = (...args: Parameters<typeof originalEnqueue>) => { queued.push(args); return originalEnqueue(...args); };

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const imageUrl = 'https://files.freshservice.com/inline.png?token=1';
    const ticket: any = {
      id: 7,
      subject: 'old subject',
      description: `<p>Hello</p><p><img src="${imageUrl}" data-id="77"></p>`,
      status: 3,
      priority: 2,
      responder_id: null,
      custom_fields: { tier: 'Gold' },
      attachments: [{ id: 77, attachment_url: imageUrl }],
      updated_at: '2026-01-01T00:00:00.000Z'
    };

    let issue: any;
    let createCalls = 0;
    let updateCalls = 0;
    let freshUpdates = 0;
    let transitionCalls = 0;
    let attachmentUploads = 0;
    let clock = Date.parse('2026-01-01T00:00:01.000Z');
    const tick = () => new Date(clock += 1000).toISOString();

    const jira: any = {
      createIssue: async (params: any) => {
        createCalls++;
        issue = {
          id: '101',
          key: 'P-1',
          fields: {
            project: { key: 'P' },
            issuetype: { name: 'Task' },
            summary: params.summary,
            description: descriptionToAdf(params.description),
            status: { name: 'Submitted' },
            priority: { name: 'Medium' },
            assignee: null,
            customfield_1: params.customFields?.customfield_1,
            attachment: [],
            updated: '2026-01-01T00:00:01.500Z'
          }
        };
        throw new Error('lost response');
      },
      findCreationMarker: async (marker: string) => {
        const text = JSON.stringify(issue?.fields?.description || {});
        return text.includes(marker) ? [{ id: issue.id, key: issue.key }] : [];
      },
      getIssue: async () => structuredClone(issue),
      getCreationStatusHistory: async () => 'unchanged',
      transitionIssueToStatus: async (_key: string, status: string) => {
        transitionCalls++;
        issue.fields.status = { name: status };
        issue.fields.updated = tick();
        return true;
      },
      validateFieldsAgainstEditMeta: async (_key: string, fields: any) => ({ validFields: fields, droppedFields: [] }),
      addAttachment: async (_key: string, filename: string) => {
        attachmentUploads++;
        const att = { id: '501', filename, size: pngBytes.length };
        issue.fields.attachment.push(att);
        issue.fields.updated = tick();
        return [att];
      },
      getAttachmentMediaId: async (id: string) => id === '501' ? 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' : undefined,
      updateIssue: async (_key: string, fields: any, description?: any) => {
        updateCalls++;
        Object.assign(issue.fields, structuredClone(fields));
        if (description !== undefined) {
          const adf = typeof description === 'string' ? descriptionToAdf(description) : structuredClone(description);
          // Simulate Jira stripping media alt and adding width on save
          for (const node of adf.content || []) {
            if (node.type === 'mediaSingle' && node.content?.[0]?.attrs) {
              delete node.content[0].attrs.alt;
              node.content[0].attrs.width = 640;
            }
          }
          issue.fields.description = adf;
        }
        issue.fields.updated = tick();
      }
    };

    const fresh: any = {
      getTicket: async () => structuredClone(ticket),
      getAttachmentPageUrl: (id: number) => `https://files.freshservice.com/helpdesk/attachments/${id}`,
      getConversations: async () => [],
      updateTicket: async (_id: number, payload: any) => {
        freshUpdates++;
        Object.assign(ticket, payload);
        return structuredClone(ticket);
      },
      downloadAttachment: async () => pngBytes
    };

    const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
    engine.getClients = () => ({ jiraClient: jira, freshClient: fresh, ...ids });

    try {
      await assert.rejects(engine.handleFreshEvent({ integrationId: rule.id, ticket: structuredClone(ticket) }), /lost response/);
      assert.equal(createCalls, 1);

      if (editBeforeRecovery) {
        ticket.subject = 'new subject';
        ticket.updated_at = '2026-01-01T00:00:02.000Z';
      }

      // Recovery run: finds P-1, preserves unset snapshots/checksums, sets pendingCreationRecovery & pendingPostCreate.
      await engine.handleFreshEvent({ integrationId: rule.id, ticket: structuredClone(ticket) });
      assert.equal(createCalls, 1);
      assert.equal(transitionCalls, 0);
      assert.equal(attachmentUploads, 0);
      assert.equal(queued.length, 1);

      const recoveredLink = db.getSyncLinkByFreshId(ids.freshConnectionId, 7)!;
      assert.equal(recoveredLink.jiraChecksum ?? undefined, undefined);
      assert.equal(recoveredLink.freshChecksum ?? undefined, undefined);
      assert.equal(recoveredLink.metadata?.jiraSnapshot?.summary, 'old subject');
      assert.equal(recoveredLink.metadata?.jiraSnapshot?.status, undefined);
      assert.equal(recoveredLink.metadata?.freshSnapshot, undefined);
      assert.equal(recoveredLink.metadata?.pendingCreationRecovery, 'FRESH_TO_JIRA');
      assert.equal(recoveredLink.metadata?.pendingPostCreate, true);

      // Reverse JIRA_TO_FRESH poll must reject while recovery is pending and must not overwrite Freshworks.
      await assert.rejects(engine.handleJiraEvent({ integrationId: rule.id, issue: structuredClone(issue) }), /awaiting Freshworks creation recovery/);
      assert.equal(freshUpdates, 0);

      // Follow-up FRESH_TO_JIRA poll repairs status, fields, and inline image even under LAST_WINS.
      await engine.handleFreshEvent({ integrationId: rule.id, triggerSource: 'POLLING', ticket: structuredClone(ticket) });
      assert.equal(transitionCalls, 1);
      assert.equal(issue.fields.status.name, 'In Progress');
      assert.equal(issue.fields.summary, editBeforeRecovery ? 'new subject' : 'old subject');
      assert.equal(issue.fields.customfield_1, 'Gold');
      assert.equal(attachmentUploads, 1);
      assert.ok(issue.fields.description.content.some((n: any) => n.type === 'mediaSingle'));

      const repairedLink = db.getSyncLinkByFreshId(ids.freshConnectionId, 7)!;
      assert.equal(repairedLink.metadata?.pendingCreationRecovery, undefined);
      assert.equal(repairedLink.metadata?.pendingPostCreate, undefined);
      assert.equal(repairedLink.metadata?.jiraSnapshot?.status, 'In Progress');
      assert.ok(repairedLink.metadata?.freshSnapshot);
      assert.ok(repairedLink.freshChecksum);

      // Subsequent round-trip polls must not echo or upload again.
      const updatesAfterRepair = updateCalls;
      await engine.handleJiraEvent({ integrationId: rule.id, triggerSource: 'POLLING', issue: structuredClone(issue) });
      await engine.handleFreshEvent({ integrationId: rule.id, triggerSource: 'POLLING', ticket: structuredClone(ticket) });
      await engine.handleJiraEvent({ integrationId: rule.id, triggerSource: 'POLLING', issue: structuredClone(issue) });
      assert.equal(freshUpdates, 0);
      assert.equal(updateCalls, updatesAfterRepair);
      assert.equal(transitionCalls, 1);
      assert.equal(attachmentUploads, 1);
    } finally { db.close(); }
  });
}

test('FRESH_TO_JIRA recovered creation under LAST_WINS preserves a newer Jira summary edit instead of overwriting it with Freshworks subject', async () => {
  const db = new AppDatabase(':memory:');
  const rule: any = {
    id: 'rule',
    name: 'Rule',
    enabled: true,
    jiraProjectKey: 'P',
    jiraIssueType: 'Task',
    direction: 'BIDIRECTIONAL',
    conflictResolution: 'LAST_WINS',
    statusMappings: [],
    priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] },
    fieldMappings: [],
    issueLinking: { syncRemoteLinks: false },
    subtaskSync: { enabled: false },
    syncComments: false,
    syncInternalNotes: false,
    syncAttachments: false,
    syncInlineImages: false,
    pairingCommentEnabled: false
  };
  const ids = saveConnectedIntegration(db, rule);

  const ticket: any = {
    id: 7,
    subject: 'old subject',
    description: '<p>Body</p>',
    status: 2,
    priority: 2,
    responder_id: null,
    updated_at: '2026-01-01T00:00:00.000Z'
  };

  let issue: any;
  let createCalls = 0;
  const jira: any = {
    createIssue: async (params: any) => {
      createCalls++;
      issue = {
        id: '101',
        key: 'P-1',
        fields: {
          project: { key: 'P' },
          issuetype: { name: 'Task' },
          summary: params.summary,
          description: descriptionToAdf(params.description),
          status: { name: 'Open' },
          priority: { name: 'Medium' },
          assignee: null,
          updated: '2026-01-01T00:00:01.000Z'
        }
      };
      throw new Error('lost response');
    },
    findCreationMarker: async (marker: string) => (
      JSON.stringify(issue?.fields?.description || {}).includes(marker)
        ? [{ id: issue.id, key: issue.key }]
        : []
    ),
    getIssue: async () => structuredClone(issue),
    getCreationStatusHistory: async () => 'unchanged',
    transitionIssueToStatus: async (_key: string, status: string) => {
      issue.fields.status = { name: status };
      return true;
    },
    validateFieldsAgainstEditMeta: async (_key: string, fields: any) => ({ validFields: fields, droppedFields: [] }),
    updateIssue: async (_key: string, fields: any, description?: any) => {
      if (fields.summary !== undefined) issue.fields.summary = fields.summary;
      if (fields.description !== undefined) issue.fields.description = structuredClone(fields.description);
      else if (description !== undefined) issue.fields.description = descriptionToAdf(description);
      issue.fields.updated = '2026-01-01T00:00:05.000Z';
    }
  };
  const fresh: any = {
    getTicket: async () => structuredClone(ticket),
    updateTicket: async (_id: number, payload: any) => {
      if (payload.subject !== undefined) ticket.subject = payload.subject;
      if (payload.description !== undefined) ticket.description = payload.description;
      ticket.updated_at = '2026-01-01T00:00:06.000Z';
      return structuredClone(ticket);
    }
  };

  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.getClients = () => ({ jiraClient: jira, freshClient: fresh, ...ids });

  try {
    await assert.rejects(engine.handleFreshEvent({ integrationId: rule.id, ticket: structuredClone(ticket) }), /lost response/);
    assert.equal(createCalls, 1);

    // User edits the newly created Jira issue before recovery completes.
    issue.fields.summary = 'edited in Jira';
    issue.fields.updated = '2026-01-01T00:00:03.000Z';

    // Recovery links P-1 and defers update to follow-up FRESH_TO_JIRA job.
    await engine.handleFreshEvent({ integrationId: rule.id, ticket: structuredClone(ticket) });
    assert.equal(issue.fields.summary, 'edited in Jira');

    // Follow-up FRESH_TO_JIRA recovery must respect LAST_WINS and NOT overwrite 'edited in Jira' with 'old subject'.
    await engine.handleFreshEvent({ integrationId: rule.id, triggerSource: 'POLLING', ticket: structuredClone(ticket) });
    assert.equal(issue.fields.summary, 'edited in Jira');
    const recoveredLink = db.getSyncLinkByFreshId(ids.freshConnectionId, 7)!;
    assert.equal(recoveredLink.metadata?.pendingCreationRecovery, undefined);

    // Subsequent JIRA_TO_FRESH poll propagates 'edited in Jira' to Freshworks.
    await engine.handleJiraEvent({ integrationId: rule.id, triggerSource: 'POLLING', issue: structuredClone(issue) });
    assert.equal(ticket.subject, 'edited in Jira');
  } finally { db.close(); }
});

test('FRESH_TO_JIRA recovered creation enriches the persisted pre-POST snapshot with the recovered Jira key without a false conflict', async () => {
  const db = new AppDatabase(':memory:');
  const rule: any = {
    id: 'rule',
    name: 'Rule',
    enabled: true,
    jiraProjectKey: 'P',
    jiraIssueType: 'Task',
    direction: 'BIDIRECTIONAL',
    conflictResolution: 'LAST_WINS',
    statusMappings: [],
    priorityMappings: [],
    userSync: { autoMapByEmail: false, userMappings: [] },
    fieldMappings: [{ jiraField: 'key', freshField: 'custom_fields.jira_key', direction: 'JIRA_TO_FRESH' }],
    issueLinking: { syncRemoteLinks: false },
    subtaskSync: { enabled: false },
    syncComments: false,
    syncInternalNotes: false,
    syncAttachments: false,
    syncInlineImages: false,
    pairingCommentEnabled: false
  };
  const ids = saveConnectedIntegration(db, rule);

  const ticket: any = {
    id: 7,
    subject: 'old',
    description: '<p>Body</p>',
    status: 2,
    priority: 2,
    responder_id: null,
    updated_at: '2026-01-01T00:00:00.000Z'
  };

  let issue: any;
  const jira: any = {
    createIssue: async (params: any) => {
      issue = {
        id: '101',
        key: 'P-1',
        fields: {
          project: { key: 'P' },
          issuetype: { name: 'Task' },
          summary: params.summary,
          description: descriptionToAdf(params.description),
          status: { name: 'Open' },
          priority: { name: 'Medium' },
          assignee: null,
          updated: '2026-01-01T00:00:01.000Z'
        }
      };
      throw new Error('lost response');
    },
    findCreationMarker: async (marker: string) => (
      JSON.stringify(issue?.fields?.description || {}).includes(marker)
        ? [{ id: issue.id, key: issue.key }]
        : []
    ),
    getIssue: async () => structuredClone(issue),
    getCreationStatusHistory: async () => 'unchanged',
    transitionIssueToStatus: async (_key: string, status: string) => {
      issue.fields.status = { name: status };
      return true;
    },
    validateFieldsAgainstEditMeta: async (_key: string, fields: any) => ({ validFields: fields, droppedFields: [] }),
    updateIssue: async (_key: string, fields: any, description?: any) => {
      if (fields.summary !== undefined) issue.fields.summary = fields.summary;
      if (fields.description !== undefined) issue.fields.description = structuredClone(fields.description);
      else if (description !== undefined) issue.fields.description = descriptionToAdf(description);
      issue.fields.updated = '2026-01-01T00:00:05.000Z';
    }
  };
  const fresh: any = {
    getTicket: async () => structuredClone(ticket),
    updateTicket: async (_id: number, payload: any) => {
      if (payload.subject !== undefined) ticket.subject = payload.subject;
      ticket.updated_at = '2026-01-01T00:00:06.000Z';
      return structuredClone(ticket);
    }
  };

  const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
  engine.getClients = () => ({ jiraClient: jira, freshClient: fresh, ...ids });

  try {
    await assert.rejects(engine.handleFreshEvent({ integrationId: rule.id, ticket: structuredClone(ticket) }), /lost response/);

    const intent = db.getCreationIntent('FRESH_TO_JIRA', '7', ids.freshConnectionId)!;
    assert.ok(intent.sourceSnapshot, 'creation baseline is persisted before the POST');
    assert.equal((intent.sourceSnapshot as any).customFields?.key, undefined);

    // Freshworks subject is edited, while Jira has non-field activity (comment/timestamp bump) keeping summary 'old'.
    ticket.subject = 'new in Fresh';
    ticket.updated_at = '2026-01-01T00:00:02.000Z';
    issue.fields.updated = '2026-01-01T00:00:03.000Z';

    await engine.handleFreshEvent({ integrationId: rule.id, ticket: structuredClone(ticket) });
    const recovered = db.getSyncLinkByFreshId(ids.freshConnectionId, 7)!;
    assert.equal(recovered.metadata?.jiraSnapshot?.customFields?.key, 'P-1');
    await engine.handleFreshEvent({ integrationId: rule.id, triggerSource: 'POLLING', ticket: structuredClone(ticket) });
    assert.equal(issue.fields.summary, 'new in Fresh');

    await engine.handleJiraEvent({ integrationId: rule.id, triggerSource: 'POLLING', issue: structuredClone(issue) });
    assert.equal(ticket.subject, 'new in Fresh');
  } finally { db.close(); }
});

for (const history of ['changed', 'unknown', 'concurrent'] as const) {
  test(`FRESH_TO_JIRA recovery preserves Jira status with ${history} status evidence while syncing safe fields`, async () => {
    const db = new AppDatabase(':memory:');
    const rule: any = {
      id: 'rule',
      name: 'Rule',
      enabled: true,
      jiraProjectKey: 'P',
      jiraIssueType: 'Task',
      direction: 'BIDIRECTIONAL',
      conflictResolution: 'LAST_WINS',
      statusMappings: [
        { jiraStatus: 'In Progress', freshStatus: 3, direction: 'BIDIRECTIONAL' },
        { jiraStatus: 'Backlog', freshStatus: 4, direction: 'JIRA_TO_FRESH' }
      ],
      priorityMappings: [],
      userSync: { autoMapByEmail: false, userMappings: [] },
      fieldMappings: [],
      issueLinking: { syncRemoteLinks: false },
      subtaskSync: { enabled: false },
      syncComments: false,
      syncInternalNotes: false,
      syncAttachments: false,
      syncInlineImages: false,
      pairingCommentEnabled: false
    };
    const ids = saveConnectedIntegration(db, rule);

    const ticket: any = {
      id: 7,
      subject: 'Ticket subject',
      description: '<p>Body</p>',
      status: 3,
      priority: 2,
      responder_id: null,
      updated_at: '2026-01-01T00:00:00.000Z'
    };

    let issue: any;
    let transitions = 0;
    const jira: any = {
      createIssue: async (params: any) => {
        issue = {
          id: '101',
          key: 'P-1',
          fields: {
            project: { key: 'P' },
            issuetype: { name: 'Task' },
            summary: params.summary,
            description: descriptionToAdf(params.description),
            status: { name: 'Open' },
            priority: { name: 'Medium' },
            assignee: null,
            updated: '2026-01-01T00:00:01.000Z'
          }
        };
        throw new Error('lost response');
      },
      findCreationMarker: async (marker: string) => (
        JSON.stringify(issue?.fields?.description || {}).includes(marker)
          ? [{ id: issue.id, key: issue.key }]
          : []
      ),
      getIssue: async () => structuredClone(issue),
      getCreationStatusHistory: async () => {
        if (history !== 'concurrent') return history;
        issue.fields.status = { name: 'Backlog' };
        return 'unchanged';
      },
      transitionIssueToStatus: async (_key: string, status: string) => {
        transitions++;
        issue.fields.status = { name: status };
        issue.fields.updated = '2026-01-01T00:00:05.000Z';
        return true;
      },
      validateFieldsAgainstEditMeta: async (_key: string, fields: any) => ({ validFields: fields, droppedFields: [] }),
      updateIssue: async (_key: string, fields: any, description?: any) => {
        if (fields.summary !== undefined) issue.fields.summary = fields.summary;
        if (fields.description !== undefined) issue.fields.description = structuredClone(fields.description);
        else if (description !== undefined) issue.fields.description = descriptionToAdf(description);
        issue.fields.updated = '2026-01-01T00:00:05.000Z';
      }
    };
    const fresh: any = {
      getTicket: async () => structuredClone(ticket),
      updateTicket: async (_id: number, fields: any) => { Object.assign(ticket, fields); return structuredClone(ticket); }
    };

    const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
    engine.getClients = () => ({ jiraClient: jira, freshClient: fresh, ...ids });

    try {
      await assert.rejects(engine.handleFreshEvent({ integrationId: rule.id, ticket: structuredClone(ticket) }), /lost response/);

      // A Jira user can change the status before recovery or while the changelog is being read.
      issue.fields.status = { name: history === 'changed' ? 'Backlog' : 'Open' };
      ticket.subject = 'Fresh edit';
      ticket.updated_at = '2026-01-01T00:00:04.000Z';
      issue.fields.updated = '2026-01-01T00:00:03.000Z';

      await engine.handleFreshEvent({ integrationId: rule.id, ticket: structuredClone(ticket) });
      await engine.handleFreshEvent({ integrationId: rule.id, triggerSource: 'POLLING', ticket: structuredClone(ticket) });

      assert.equal(issue.fields.status.name, history === 'unknown' ? 'Open' : 'Backlog');
      assert.equal(issue.fields.summary, 'Fresh edit');
      assert.equal(transitions, 0);
      issue.fields.updated = '2026-01-01T00:00:06.000Z';
      await engine.handleJiraEvent({ integrationId: rule.id, triggerSource: 'POLLING', issue: structuredClone(issue) });
      assert.equal(ticket.status, history === 'unknown' ? 3 : 4);
    } finally { db.close(); }
  });
}

for (const selectedSource of ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] as const) {
  test(`FRESH_TO_JIRA legacy creation requires explicit operator recovery using ${selectedSource}`, async () => {
    const db = new AppDatabase(':memory:');
    const rule: any = {
      id: 'legacy', name: 'Legacy', enabled: true, jiraProjectKey: 'P', jiraIssueType: 'Task',
      direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', statusMappings: [], priorityMappings: [],
      userSync: { autoMapByEmail: false, userMappings: [] }, fieldMappings: [],
      issueLinking: { syncRemoteLinks: false }, subtaskSync: { enabled: false },
      syncComments: false, syncInternalNotes: false, syncAttachments: false, syncInlineImages: false,
      pairingCommentEnabled: false
    };
    const ids = saveConnectedIntegration(db, rule);
    const direction = 'FRESH_TO_JIRA' as const;
    const sourceId = '7';
    const connectionId = ids.freshConnectionId;
    const intent = db.beginCreationIntent(direction, sourceId, rule.id, connectionId);
    const issue: any = { id: '101', key: 'P-1', fields: {
      project: { key: 'P' }, issuetype: { name: 'Task' }, summary: 'Jira edit',
      description: descriptionToAdf(`<p>Jira body</p><p>${intent.marker}</p>`),
      status: { name: 'Open' }, priority: { name: 'Medium' }, assignee: null, updated: '2026-01-01T00:00:03Z'
    } };
    const ticket: any = { id: 7, subject: 'Fresh edit',
      description: `<p>Fresh body</p><p></p>`,
      status: 2, priority: 2, responder_id: null, updated_at: '2026-01-01T00:00:02Z' };
    db.setCreationIntentResult(direction, sourceId, issue, connectionId);
    assert.equal(db.getCreationIntent(direction, sourceId, connectionId)?.sourceSnapshot, undefined);
    let writes = 0;
    const jira: any = {
      getIssue: async () => structuredClone(issue), getCreationStatusHistory: async () => 'unknown',
      validateFieldsAgainstEditMeta: async (_key: string, fields: any) => ({ validFields: fields, droppedFields: [] }),
      updateIssue: async (_key: string, fields: any, description?: any) => {
        writes++; Object.assign(issue.fields, structuredClone(fields));
        if (description !== undefined) issue.fields.description = descriptionToAdf(description);
      },
      transitionIssueToStatus: async (_key: string, name: string) => {
        writes++;
        issue.fields.status = { name };
        return true;
      }
    };
    const fresh: any = {
      getTicket: async () => structuredClone(ticket),
      updateTicket: async (_id: number, fields: any) => { writes++; Object.assign(ticket, fields); return structuredClone(ticket); }
    };
    const engine: any = new SyncEngine(db, { sendFailureAlert: async () => {} } as any);
    engine.getClients = () => ({ jiraClient: jira, freshClient: fresh, ...ids });
    const run = async (extra: any = {}) => selectedSource === 'JIRA_TO_FRESH'
      ? engine.handleJiraEvent({ integrationId: rule.id, issue: structuredClone(issue), ...extra })
      : engine.handleFreshEvent({ integrationId: rule.id, ticket: structuredClone(ticket), ...extra });
    try {
      if (selectedSource === 'JIRA_TO_FRESH') {
        // Simulate an upgrade with the pair already linked and a speculative snapshot.
        db.saveSyncLink({ id: 'old-link', integrationId: rule.id, jiraIssueKey: issue.key, jiraIssueId: issue.id,
          freshTicketId: ticket.id, lastSyncedAt: '', metadata: {
            pendingCreationRecovery: 'FRESH_TO_JIRA',
            pendingMarkerCleanup: { target: 'JIRA', marker: intent.marker },
            jiraSnapshot: { summary: ticket.subject }
          } });
        await engine.handleJiraEvent({ integrationId: rule.id, issue: structuredClone(issue) });
      } else {
        await engine.handleFreshEvent({ integrationId: rule.id, ticket: structuredClone(ticket) });
      }
      const link = db.getSyncLinkByFreshId(ids.freshConnectionId, 7)!;
      assert.equal(link.metadata?.creationRecoveryNeedsReview, true);
      assert.equal(link.metadata?.jiraSnapshot, undefined);
      const savedRule = db.getIntegration(rule.id)!;
      db.saveIntegration({ ...savedRule, syncComments: true, triggerFilters: {
        jiraFilters: [{ field: 'summary', operator: 'EQUALS', value: 'filtered out' }],
        freshFilters: [{ field: 'subject', operator: 'EQUALS', value: 'filtered out' }]
      } });
      // The clients do not implement comment reads here. Neither direction should reach
      // resource processing when filters reject a pair awaiting review.
      await engine.handleJiraEvent({ integrationId: rule.id, triggerSource: 'POLLING', issue: structuredClone(issue) });
      await engine.handleFreshEvent({ integrationId: rule.id, triggerSource: 'POLLING', ticket: structuredClone(ticket) });
      db.saveIntegration(savedRule);
      await run({ triggerSource: 'POLLING' });
      await engine.handleJiraEvent({ integrationId: rule.id, triggerSource: 'POLLING', issue: structuredClone(issue) });
      await engine.handleFreshEvent({ integrationId: rule.id, triggerSource: 'POLLING', ticket: structuredClone(ticket) });
      await run({ triggerSource: 'MANUAL', forceFieldSync: true, resumeCreationRecovery: true, resumeCreationRecoveryLinkId: 'wrong-link' });
      assert.equal(db.getSyncLinkByFreshId(ids.freshConnectionId, 7)?.metadata?.creationRecoveryNeedsReview, true);
      await run({ triggerSource: 'MANUAL', forceFieldSync: true });
      assert.equal(writes, 0);
      assert.equal(issue.fields.summary, 'Jira edit');
      assert.equal(ticket.subject, 'Fresh edit');
      await run({ triggerSource: 'MANUAL', forceFieldSync: true, resumeCreationRecovery: true, resumeCreationRecoveryLinkId: link.id });
      assert.equal(db.getSyncLinkByFreshId(ids.freshConnectionId, 7)?.metadata?.creationRecoveryNeedsReview, undefined);
      assert.equal(selectedSource === 'JIRA_TO_FRESH' ? ticket.subject : issue.fields.summary,
        selectedSource === 'JIRA_TO_FRESH' ? 'Jira edit' : 'Fresh edit');
      const writesAfterResume = writes;
      await engine.handleFreshEvent({ integrationId: rule.id, triggerSource: 'POLLING', ticket: structuredClone(ticket) });
      await engine.handleJiraEvent({ integrationId: rule.id, triggerSource: 'POLLING', issue: structuredClone(issue) });
      assert.equal(writes, writesAfterResume);
    } finally { db.close(); }
  });
}
