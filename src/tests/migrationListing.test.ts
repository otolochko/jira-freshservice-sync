import test from 'node:test';
import assert from 'node:assert/strict';
import { FreshClient } from '../services/freshservice/freshClient.js';
import { listFreshTicketIds, listJiraIssueKeys } from '../services/migration/migrationListing.js';
import type { FreshConfig, FreshTicket } from '../types/index.js';

/**
 * JFSHD-164: the listings a migration puts its item list from. The Freshdesk listing by update time runs the real
 * FreshClient over a fake transport that filters, orders and pages like the ticket listing API.
 */

const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const BASE = Date.parse('2024-03-01T00:00:00.000Z');
const EPOCH = '1970-01-01T00:00:00Z';
const iso = (at: number) => new Date(at).toISOString();

interface Row {
  id: number;
  /** Where the listing has the ticket: what `updated_since` and the order go by. */
  at: number;
  /** The `updated_at` of the answer when the listing has not moved the ticket yet; else `at`. */
  updatedAt?: number;
  createdAt?: number;
  company_id?: number;
}

/** A Freshworks client whose ticket listing answers from `rows`: `updated_since` (inclusive), `company_id`, ascending order, pages. */
function freshdesk(rows: Row[], platform: FreshConfig['platform'] = 'freshdesk') {
  const byTime = () => rows.sort((a, b) => a.at - b.at || a.id - b.id);
  byTime();
  const requests: any[] = [];
  /** Run before the request with this number (1 is the first) is answered. */
  const before = new Map<number, () => void>();
  const client = new FreshClient({ platform, domain: platform === 'freshdesk' ? 'example.freshdesk.com' : 'example.freshservice.com', apiKey: 'k' });
  (client as any).client = { get: async (url: string, { params }: any) => {
    assert.equal(url, '/api/v2/tickets');
    requests.push(params);
    before.get(requests.length)?.();
    const since = Date.parse(params.updated_since);
    let low = 0;
    for (let high = rows.length; low < high;) {
      const middle = (low + high) >> 1;
      if (rows[middle].at < since) low = middle + 1; else high = middle;
    }
    const matching = params.company_id ? rows.slice(low).filter(row => row.company_id === params.company_id) : rows;
    const from = (params.company_id ? 0 : low) + (params.page - 1) * params.per_page;
    return { data: matching.slice(from, from + params.per_page)
      .map(row => ({ id: row.id, updated_at: iso(row.updatedAt ?? row.at), created_at: iso(row.createdAt ?? BASE - 1000), company_id: row.company_id ?? null })) };
  } };
  /** Moves a ticket to the end of the listing, as an update does. */
  const update = (id: number, at: number) => { rows.find(row => row.id === id)!.at = at; byTime(); };
  return { client, requests, before, update };
}

/** Tickets 1..count, updated one second apart. */
const oneASecond = (count: number): Row[] => Array.from({ length: count }, (_, i) => ({ id: i + 1, at: BASE + i * 1000 }));
const upTo = (count: number) => Array.from({ length: count }, (_, i) => String(i + 1));
const direct = <T>(run: () => Promise<T>) => run();

async function collect(pages: AsyncGenerator<string[]>): Promise<string[]> {
  const ids: string[] = [];
  for await (const page of pages) ids.push(...page);
  return ids;
}
const list = (client: FreshClient, filter = '', isFreshdesk = true, workspaceId?: number) =>
  collect(listFreshTicketIds(client, filter, { isFreshdesk, workspaceId, now: () => NOW }, direct));
/** Every ticket once, in the order first listed, as the item list keeps them. */
const unique = (ids: string[]) => [...new Set(ids)];
const asked = (requests: any[]) => requests.map(params => [params.updated_since, params.page]);

test('the Freshdesk listing goes past 300 full pages by moving updated_since, one second back, and reads every ticket', async () => {
  const { client, requests } = freshdesk(oneASecond(31_000));
  const ids = await list(client);
  assert.deepEqual(unique(ids), upTo(31_000));
  assert.deepEqual(requests[0], { updated_since: EPOCH, page: 1, per_page: 100, order_type: 'asc', order_by: 'updated_at' });
  // Each window starts one second before the last ticket of the one before: two tickets again, 98 new ones.
  assert.deepEqual(asked(requests.slice(1, 3)), [[iso(BASE + 98_000), 1], [iso(BASE + 196_000), 1]]);
  assert.equal(requests.length, 317);
  assert.ok(requests.every(params => params.page === 1));
});

test('more tickets of one second than a page holds are read by page numbers, then the listing moves on', async () => {
  const group = BASE + 100_000;
  const rows: Row[] = [...oneASecond(3), ...Array.from({ length: 250 }, (_, i) => ({ id: i + 4, at: group })),
    { id: 254, at: group + 60_000 }, { id: 255, at: group + 61_000 }];
  const { client, requests } = freshdesk(rows);
  assert.deepEqual(unique(await list(client)), upTo(255));
  // The group is read to its end and back to page 1; then only what was updated since the end was read is asked for.
  const pages = [1, 2, 3, 2, 1].map(page => [iso(group - 1000), page]);
  assert.deepEqual(asked(requests), [[EPOCH, 1], ...pages, [iso(group + 30_000), 1]]);
});

test('a ticket updated between the pages of one second moves the others one place up; the way back reads the one that slipped', async () => {
  const group = BASE + 100_000;
  for (const after of [5, 500]) {
    const rows: Row[] = [...Array.from({ length: 250 }, (_, i) => ({ id: i + 1, at: group })),
      ...Array.from({ length: after }, (_, i) => ({ id: i + 251, at: group + (i + 1) * 60_000 }))];
    const { client, before, update } = freshdesk(rows);
    // Ticket 101 is now the last one of the first page, which is already read.
    before.set(3, () => update(5, NOW - 3_600_000));
    assert.deepEqual([...new Set(await list(client))].sort((a, b) => Number(a) - Number(b)), upTo(250 + after));
  }
});

test('a ticket updated while the listing runs moves to its end and is listed again; none is missed', async () => {
  const rows = oneASecond(250);
  const { client, before, update } = freshdesk(rows);
  // Before the second page: ticket 50, already read, and ticket 150, not yet, are updated.
  before.set(2, () => { update(50, BASE + 600_000); update(150, BASE + 600_000); });
  const ids = await list(client);
  assert.deepEqual([...unique(ids)].sort((a, b) => Number(a) - Number(b)), upTo(250));
  assert.deepEqual(ids.slice(-2), ['50', '150']);
  assert.equal(ids.filter(id => id === '50').length, 2);
  assert.equal(ids.filter(id => id === '150').length, 1);
});

test('a ticket updated just now but still listed at its old place does not move the listing past the unread ones', async () => {
  const rows = oneASecond(250);
  rows[99].updatedAt = NOW - 10_000; // the last ticket of the first page
  const { client, requests } = freshdesk(rows);
  assert.deepEqual(unique(await list(client)), upTo(250));
  // The second page ends settled, so the listing moves on from there after the way back; then the short end once more.
  assert.deepEqual(asked(requests), [[EPOCH, 1], [EPOCH, 2], [EPOCH, 1], [iso(BASE + 198_000), 1]]);
});

test('a full page of tickets all updated just now gives no point to move to, so the next page is asked for', async () => {
  const rows = Array.from({ length: 150 }, (_, i) => ({ id: i + 1, at: NOW - 30_000 + i }));
  const { client, requests } = freshdesk(rows);
  assert.deepEqual(unique(await list(client)), upTo(150));
  assert.deepEqual(asked(requests), [[EPOCH, 1], [EPOCH, 2], [EPOCH, 1], [iso(NOW - 61_000 + 149), 1], [iso(NOW - 61_000 + 149), 2], [iso(NOW - 61_000 + 149), 1]]);
});

test('an account where tickets are updated and created all the time still ends its listing, with every ticket', async () => {
  // Eight updates and one new ticket a second, two seconds a request: the clock moves on with every request.
  const rows: Row[] = [...oneASecond(300), ...Array.from({ length: 1500 }, (_, i) => ({ id: i + 301, at: NOW - 300_000 + i * 200 }))];
  const { client, requests, before, update } = freshdesk(rows);
  let clock = NOW;
  let updated = 0;
  for (let request = 1; request < 400; request++) {
    before.set(request, () => {
      for (let i = 0; i < 18; i++) {
        const at = clock + i * 110;
        if (i % 9 === 0) rows.push({ id: 10_000 + updated, at, createdAt: at });
        else update(1 + (updated * 7) % 1800, at);
        updated++;
      }
      clock += 2000;
    });
  }
  const ids = new Set(await collect(listFreshTicketIds(client, '', { isFreshdesk: true, now: () => clock }, direct)));
  assert.deepEqual(upTo(1800).filter(id => !ids.has(id)), []);
  assert.ok(requests.length < 80, `${requests.length} requests`);
});

test('a bulk action over a group while it is read hides none of its tickets', async () => {
  const group = BASE + 100_000;
  const { client, before, update } = freshdesk(Array.from({ length: 550 }, (_, i) => ({ id: i + 1, at: group })));
  // One update between two pages, then a hundred between two pages of the next reading: both move ticket 201 up.
  before.set(4, () => update(1, NOW));
  before.set(7, () => { for (let id = 2; id <= 101; id++) update(id, NOW + id); });
  const ids = new Set(await list(client));
  assert.deepEqual(upTo(550).filter(id => !ids.has(id)), []);
});

test('a company migration asks Freshdesk for that company only and checks each ticket', async () => {
  const rows = oneASecond(500).map(row => ({ ...row, company_id: row.id % 2 ? 5 : 6 }));
  const { client, requests } = freshdesk(rows);
  const odd = Array.from({ length: 250 }, (_, i) => String(2 * i + 1));
  assert.deepEqual(unique(await list(client, 'company_id:5')), odd);
  assert.deepEqual(requests[0], { updated_since: EPOCH, page: 1, per_page: 100, order_type: 'asc', order_by: 'updated_at', company_id: 5 });
  assert.ok(requests.every(params => params.company_id === 5));
  assert.equal(requests.length, 3);

  // An answer that cannot be checked is not migrated.
  const unscoped = new FreshClient({ platform: 'freshdesk', domain: 'example.freshdesk.com', apiKey: 'k' });
  (unscoped as any).client = { get: async () => ({ data: [{ id: 1, updated_at: iso(BASE) }] }) };
  await assert.rejects(list(unscoped, 'company_id:5'), { message: 'Cannot verify migration company scope: ticket has no company_id' });
});

test('a Freshdesk answer out of update order fails the listing', async () => {
  const client = new FreshClient({ platform: 'freshdesk', domain: 'example.freshdesk.com', apiKey: 'k' });
  (client as any).client = { get: async () => ({ data: Array.from({ length: 100 }, (_, i) => ({ id: i + 1, updated_at: iso(BASE - i * 1000) })) }) };
  await assert.rejects(list(client), { message: 'Freshdesk did not list the tickets by update time' });
});

test('more than 30,000 tickets updated in one second stop the listing at the page cap with what to do', async () => {
  const client = new FreshClient({ platform: 'freshdesk', domain: 'example.freshdesk.com', apiKey: 'k' });
  const page = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, updated_at: iso(BASE) }));
  const requests: any[] = [];
  (client as any).client = { get: async (_url: string, { params }: any) => { requests.push(params); return { data: page }; } };
  await assert.rejects(list(client), { message: `Freshdesk listing page limit reached: more than 30,000 tickets were updated at ${iso(BASE - 1000)}; `
    + 'narrow the migration with a created_at query' });
  // The first window, then pages 1 to 300 of the second.
  assert.equal(requests.length, 301);
  assert.deepEqual(asked(requests.slice(-1)), [[iso(BASE - 1000), 300]]);
});

test('only a Freshdesk listing without a query or with a company goes by update time', async () => {
  const listed: Array<[string, string, Record<string, unknown>]> = [];
  const client = (platform: FreshConfig['platform']) => {
    const fresh = new FreshClient({ platform, domain: `example.${platform}.com`, apiKey: 'k' });
    (fresh as any).client = { get: async (url: string, { params }: any) => {
      listed.push([platform!, url, params]);
      const tickets: FreshTicket[] = [{ id: 1, company_id: 5 } as FreshTicket];
      return { data: url === '/api/v2/search/tickets' ? { results: tickets, total: 1 } : url === '/api/v2/tickets/filter' ? { tickets, total: 1 } : tickets };
    } };
    return fresh;
  };
  await list(client('freshdesk'), 'status:2');
  await list(client('freshservice'), '', false, 3);
  await list(client('freshservice'), 'status:2', false);
  await list(client('freshdesk'), ' company_id:5 ');
  assert.deepEqual(listed, [
    ['freshdesk', '/api/v2/search/tickets', { query: '"status:2"', page: 1 }],
    ['freshservice', '/api/v2/tickets', { page: 1, per_page: 100, updated_since: EPOCH, workspace_id: 3 }],
    ['freshservice', '/api/v2/tickets/filter', { query: '"status:2"', page: 1 }],
    ['freshdesk', '/api/v2/tickets', { updated_since: EPOCH, page: 1, per_page: 100, order_type: 'asc', order_by: 'updated_at', company_id: 5 }]
  ]);
});

test('a listed record without its key or id fails the listing', async () => {
  const jira: any = { searchIssues: async () => ({ total: 2, isLast: true, issues: [{ key: 'P-1' }, {}] }) };
  await assert.rejects(collect(listJiraIssueKeys(jira, 'project = P', direct)), { message: 'Jira migration record is missing its key' });
  const fresh: any = { filterTickets: async () => ({ total: 2, tickets: [{ id: 1 }, { id: 'x' }] }) };
  await assert.rejects(list(fresh, 'status:2'), { message: 'Freshworks migration record is missing its ID' });
});
