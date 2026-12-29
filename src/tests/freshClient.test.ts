import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { assertFreshRuleOptionsSupported, assertFreshTicketTypeCanCreate, FreshClient } from '../services/freshservice/freshClient.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { classifySyncError } from '../services/queue/errorClassifier.js';

function createClient(platform: 'freshservice' | 'freshdesk' = 'freshservice', domain = 'example.freshservice.com') {
  return new FreshClient({ platform, domain, apiKey: 'test-api-key' });
}

test('domain normalization strips protocol, port, trailing slashes and paths', () => {
  const c1 = new FreshClient({ platform: 'freshservice', domain: 'mycompany.freshservice.com', apiKey: 'k' });
  assert.equal((c1 as any).baseUrl, 'https://mycompany.freshservice.com');

  const c2 = new FreshClient({ platform: 'freshservice', domain: 'https://mycompany.freshservice.com/', apiKey: 'k' });
  assert.equal((c2 as any).baseUrl, 'https://mycompany.freshservice.com');

  const c3 = new FreshClient({ platform: 'freshservice', domain: 'https://mycompany.freshservice.com/helpdesk/tickets', apiKey: 'k' });
  assert.equal((c3 as any).baseUrl, 'https://mycompany.freshservice.com');

  const c4 = new FreshClient({ platform: 'freshdesk', domain: 'desk.example.com/a/tickets', apiKey: 'k' });
  assert.equal((c4 as any).baseUrl, 'https://desk.example.com');
});

test('getTicketUrl respects platform differences', () => {
  const service = createClient('freshservice', 'it.freshservice.com');
  assert.equal(service.getTicketUrl(123), 'https://it.freshservice.com/helpdesk/tickets/123');

  const desk = createClient('freshdesk', 'support.freshdesk.com');
  assert.equal(desk.getTicketUrl(123), 'https://support.freshdesk.com/a/tickets/123');
});

test('testConnection succeeds with /api/v2/agents/me and populates agent identity', async () => {
  const fresh = createClient('freshservice');
  (fresh as any).client = {
    get: async (url: string) => {
      if (url === '/api/v2/agents/me') {
        return { data: { id: 98765, first_name: 'Sync', last_name: 'Bot', email: 'bot@example.com' } };
      }
      throw new Error(`Unexpected url: ${url}`);
    }
  };

  const result = await fresh.testConnection();
  assert.equal(result.success, true);
  assert.equal(result.agent?.id, 98765);
  assert.equal(result.agent?.email, 'bot@example.com');
});

test('testConnection falls back to /api/v2/ticket_form_fields for Freshservice when agents/me 404s', async () => {
  const fresh = createClient('freshservice');
  const requestedUrls: string[] = [];
  (fresh as any).client = {
    get: async (url: string) => {
      requestedUrls.push(url);
      if (url === '/api/v2/agents/me') {
        const err: any = new Error('Not found');
        err.response = { status: 404 };
        throw err;
      }
      if (url === '/api/v2/ticket_form_fields') {
        return { data: { ticket_fields: [{ id: 1, name: 'subject', label: 'Subject' }] } };
      }
      throw new Error(`Unexpected url: ${url}`);
    }
  };

  const result = await fresh.testConnection();
  assert.equal(result.success, true);
  assert.deepEqual(requestedUrls, ['/api/v2/agents/me', '/api/v2/ticket_form_fields']);
});

test('testConnection falls back to /api/v2/ticket_fields for Freshdesk when agents/me 404s', async () => {
  const desk = createClient('freshdesk', 'company.freshdesk.com');
  const requestedUrls: string[] = [];
  (desk as any).client = {
    get: async (url: string) => {
      requestedUrls.push(url);
      if (url === '/api/v2/agents/me') {
        const err: any = new Error('Not found');
        err.response = { status: 404 };
        throw err;
      }
      if (url === '/api/v2/ticket_fields') {
        return { data: [{ id: 2, name: 'description', label: 'Description' }] };
      }
      throw new Error(`Unexpected url: ${url}`);
    }
  };

  const result = await desk.testConnection();
  assert.equal(result.success, true);
  assert.deepEqual(requestedUrls, ['/api/v2/agents/me', '/api/v2/ticket_fields']);
});

test('testConnection fails fast with clear message on 401 Unauthorized', async () => {
  const fresh = createClient('freshservice');
  (fresh as any).client = {
    get: async () => {
      const err: any = new Error('Request failed with status code 401');
      err.response = { status: 401 };
      throw err;
    }
  };

  const result = await fresh.testConnection();
  assert.equal(result.success, false);
  assert.match(result.error!, /401/);
});

test('testConnection returns actionable message when endpoints return 404', async () => {
  const fresh = createClient('freshservice');
  (fresh as any).client = {
    get: async () => {
      const err: any = new Error('Request failed with status code 404');
      err.response = { status: 404 };
      throw err;
    }
  };

  const result = await fresh.testConnection();
  assert.equal(result.success, false);
  assert.match(result.error!, /HTTP 404/);
  assert.match(result.error!, /platform selection/);
});

test('getTicketFields calls ticket_form_fields for Freshservice and normalizes field shape', async () => {
  const fresh = createClient('freshservice');
  (fresh as any).client = {
    get: async (url: string) => {
      assert.equal(url, '/api/v2/ticket_form_fields');
      return {
        data: {
          ticket_fields: [
            { id: 101, name: 'subject', label: 'Ticket Subject', field_type: 'default_subject' },
            { id: 102, name: 'cf_project', label: 'Project Name', field_type: 'custom_text' }
          ]
        }
      };
    }
  };

  const fields = await fresh.getTicketFields();
  assert.equal(fields.length, 2);
  assert.equal(fields[0].id, 101);
  assert.equal(fields[0].name, 'subject');
  assert.equal(fields[0].label, 'Ticket Subject');
  assert.equal(fields[0].type, 'default_subject');
  assert.equal(fields[1].id, 102);
  assert.equal(fields[1].name, 'cf_project');
  assert.equal(fields[1].label, 'Project Name');
  assert.equal(fields[1].type, 'custom_text');
});

test('findAgentByEmail queries /api/v2/agents on Freshservice and matches e-mail case-insensitively', async () => {
  const fresh = createClient('freshservice');
  (fresh as any).client = {
    get: async (url: string, opts: any) => {
      assert.equal(url, '/api/v2/agents');
      assert.equal(opts.params.email, 'user@example.com');
      return { data: { agents: [{ id: 501, email: 'User@Example.com' }] } };
    }
  };
  const agent = await fresh.findAgentByEmail('user@example.com');
  assert.equal(agent.id, 501);
});

test('findAgentByEmail reads Freshdesk agent.contact.email from a bare array', async () => {
  const desk = createClient('freshdesk', 'company.freshdesk.com');
  (desk as any).client = {
    get: async (url: string, opts: any) => {
      assert.equal(url, '/api/v2/agents');
      assert.equal(opts.params.email, 'desk@example.com');
      return { data: [{ id: 601, contact: { email: 'desk@example.com' } }] };
    }
  };
  const agent = await desk.findAgentByEmail('desk@example.com');
  assert.equal(agent.id, 601);
});

test('findAgentByEmail returns null when only other e-mails come back', async () => {
  const fresh = createClient('freshservice');
  (fresh as any).client = { get: async () => ({ data: { agents: [{ id: 1, email: 'a@example.com' }, { id: 2, email: 'b@example.com' }] } }) };
  assert.equal(await fresh.findAgentByEmail('user@example.com'), null);
});

test('findAgentByEmail makes no request for a blank e-mail', async () => {
  const fresh = createClient('freshservice');
  let calls = 0;
  (fresh as any).client = { get: async () => { calls++; return { data: { agents: [] } }; } };
  assert.equal(await fresh.findAgentByEmail('   '), null);
  assert.equal(calls, 0);
});

test('findAgentByEmail returns null on 400/403 and rethrows other errors', async () => {
  const fresh = createClient('freshservice');
  const failWith = (status: number) => ({ get: async () => { throw Object.assign(new Error('x'), { response: { status } }); } });
  for (const status of [400, 403]) {
    (fresh as any).client = failWith(status);
    assert.equal(await fresh.findAgentByEmail('user@example.com'), null);
  }
  (fresh as any).client = failWith(500);
  await assert.rejects(() => fresh.findAgentByEmail('user@example.com'));
});

test('a department query is a filter expression on Freshservice, whose ticket listing refuses department_id (JFSHD-196)', async () => {
  const { client, requests } = recordingClient('freshservice', () => ({ data: { tickets: [{ id: 1, department_id: 42 }], total: 31 } }));
  assert.deepEqual(await client.filterTickets('department_id:42', 2), { tickets: [{ id: 1, department_id: 42 }], total: 31, pageSize: 30 });
  await client.filterTickets('department_id:42', 1, 3);
  assert.deepEqual(requests, [
    { url: '/api/v2/tickets/filter', params: { query: '"department_id:42"', page: 2 } },
    { url: '/api/v2/tickets/filter', params: { query: '"(department_id:42) AND workspace_id:3"', page: 1 } }
  ]);
});

test('a department query is refused on Freshdesk before any request, as a fatal validation error (JFSHD-196)', async () => {
  const { client, requests } = recordingClient('freshdesk');
  for (const query of ['department_id:42', ' department_id:0 ', '"department_id:42"', '(department_id:42)', 'department_id:42 AND status:2', "tag:'vip' OR (status:2 AND department_id:42)"]) {
    await assert.rejects(client.filterTickets(query), (err: any) => {
      assert.match(err.message, /^Freshdesk has no departments/, query);
      const classified = classifySyncError(err);
      return classified.category === 'VALIDATION' && classified.isFatal;
    });
  }
  assert.deepEqual(requests, []);
});

test('a Freshdesk query that only mentions department_id in a value or in a custom field name is sent (JFSHD-196)', async () => {
  const { client, requests } = recordingClient('freshdesk', () => ({ data: { results: [], total: 0 } }));
  const queries = ["tag:'department_id:42'", 'cf_department_id:42'];
  for (const query of queries) await client.filterTickets(query);
  assert.deepEqual(requests.map(request => request.params.query), queries.map(query => `"${query}"`));
});

test('a company query lists the tickets of that company on Freshdesk, 100 per page; Freshservice treats it as a filter expression', async () => {
  const desk = createClient('freshdesk');
  const requests: any[] = [];
  (desk as any).client = { get: async (url: string, options: any) => { requests.push({ url, ...options.params }); return { data: [{ id: 1, company_id: 10000180801 }] }; } };
  assert.deepEqual(await desk.filterTickets('company_id:10000180801', 3), { tickets: [{ id: 1, company_id: 10000180801 }], pageSize: 100 });
  assert.deepEqual(requests, [{ url: '/api/v2/tickets', company_id: '10000180801', page: 3, per_page: 100, updated_since: '1970-01-01T00:00:00Z' }]);
  await assert.rejects(desk.filterTickets('company_id:0'), /Invalid company ID/);
  await assert.rejects(desk.filterTickets('company_id:5', 301), /page limit/);
  assert.equal(requests.length, 1);

  const service = createClient('freshservice');
  (service as any).client = { get: async (url: string, options: any) => { requests.push({ url, ...options.params }); return { data: { tickets: [], total: 0 } }; } };
  await service.filterTickets('company_id:5');
  assert.deepEqual(requests[1], { url: '/api/v2/tickets/filter', query: '"company_id:5"', page: 1 });
});

test('unfiltered historical listing asks both products for 100 per page and reports the page size', async () => {
  for (const platform of ['freshdesk', 'freshservice'] as const) {
    const client = createClient(platform);
    const requests: any[] = [];
    (client as any).client = { get: async (_url: string, options: any) => { requests.push(options.params); return { data: { tickets: [{ id: 1 }] } }; } };
    assert.deepEqual(await client.filterTickets(''), { tickets: [{ id: 1 }], pageSize: 100 });
    assert.equal(requests[0].per_page, 100);
    // Freshservice otherwise leaves out older tickets, and Freshdesk those created over 30 days ago.
    assert.equal(requests[0].updated_since, '1970-01-01T00:00:00Z');
  }
});

test('the remote link branding follows the platform', () => {
  assert.deepEqual(createClient('freshservice').getRemoteLinkBranding(),
    { applicationType: 'com.freshworks.freshservice', iconUrl: 'https://freshservice.com/favicon.ico' });
  assert.deepEqual(createClient('freshdesk').getRemoteLinkBranding(),
    { applicationType: 'com.freshworks.freshdesk', iconUrl: 'https://freshdesk.com/favicon.ico' });
});

test('migration filters use the provider endpoint and response shape, and never fall back on errors', async () => {
  for (const platform of ['freshservice', 'freshdesk'] as const) {
    const client = createClient(platform);
    const requests: string[] = [];
    (client as any).client = { get: async (url: string, options: any) => {
      requests.push(url);
      assert.equal(options.params.query, '"status:2"');
      return { data: platform === 'freshdesk' ? { results: [{ id: 1 }], total: 1 } : { tickets: [{ id: 1 }], total: 1 } };
    } };
    assert.deepEqual(await client.filterTickets('status:2'), { tickets: [{ id: 1 }], total: 1, pageSize: 30 });
    assert.deepEqual(requests, [platform === 'freshdesk' ? '/api/v2/search/tickets' : '/api/v2/tickets/filter']);
    for (const status of [400, 404]) {
      let calls = 0;
      (client as any).client = { get: async () => { calls++; throw { response: { status } }; } };
      await assert.rejects(client.filterTickets('status:2'));
      assert.equal(calls, 1);
    }
  }
});

test('Freshdesk migration rejects search and listing page limits', async () => {
  const client = createClient('freshdesk');
  (client as any).client = { get: async () => ({ data: { results: [], total: 301 } }) };
  await assert.rejects(client.filterTickets('status:2'), /300 ticket limit/);
  await assert.rejects(client.filterTickets('status:2', 11), /page limit/);
  await assert.rejects(client.filterTickets('', 301), /page limit/);
});

test('metadata lists are empty only for 403/404 and rethrow other errors', async () => {
  for (const status of [403, 404]) {
    const fresh = createClient('freshservice');
    (fresh as any).client = { get: async () => { throw { response: { status } }; } };
    assert.deepEqual(await fresh.getAgents(), { items: [], truncated: false });
  }
  const fresh = createClient('freshservice');
  (fresh as any).client = { get: async () => { throw { response: { status: 429 } }; } };
  await assert.rejects(fresh.getAgents(), (error: any) => error.response.status === 429);
  await assert.rejects(fresh.getGroups(), (error: any) => error.response.status === 429);
  await assert.rejects(fresh.getDepartments(), (error: any) => error.response.status === 429);
});

test('metadata lists follow the Link header when an endpoint returns fewer than 100 per page, and stop at an empty page', async () => {
  const fresh = createClient('freshservice');
  const pages: number[] = [];
  (fresh as any).client = {
    get: async (_url: string, config: any) => {
      const page = config.params.page;
      pages.push(page);
      const link = page < 3 ? `<https://example.freshservice.com/api/v2/groups?page=${page + 1}&per_page=30>; rel="next"` : undefined;
      return { data: { groups: Array.from({ length: page < 3 ? 30 : 12 }, (_, i) => ({ id: page * 100 + i })) }, headers: link ? { link } : {} };
    }
  };
  const groups = await fresh.getGroups();
  assert.deepEqual(pages, [1, 2, 3]);
  assert.equal(groups.items.length, 72);
  assert.equal(groups.truncated, false);

  const empty = createClient('freshservice');
  let calls = 0;
  (empty as any).client = { get: async () => { calls++; return { data: { agents: [] }, headers: { link: '<x?page=2>; rel="next"' } }; } };
  assert.deepEqual(await empty.getAgents(), { items: [], truncated: false });
  assert.equal(calls, 1);
});

test('a metadata list sends no page to a site paused for its rate limit, also when a parallel read paused it', async () => {
  const pause = new RateLimitPause();
  const fresh = new FreshClient({ platform: 'freshservice', domain: 'example.freshservice.com', apiKey: 'k' }, { connectionId: 'fresh-1', rateLimits: pause });
  const requested: string[] = [];
  let groupsFailed!: () => void;
  const afterGroups = new Promise<void>(resolve => { groupsFailed = resolve; });
  (fresh as any).client = {
    get: async (url: string, config: any) => {
      requested.push(`${url}#${config.params.page}`);
      if (url === '/api/v2/groups') throw Object.assign(new Error('Too Many Requests'), { response: { status: 429 } });
      await afterGroups; // the first agents page is still in flight when the groups read is rate limited
      return { data: { agents: Array.from({ length: 100 }, (_, i) => ({ id: i })) } };
    }
  };
  const agentsRead = fresh.getAgents();
  // The route answers the groups 429 by pausing the site (metadataFailure), while the agents read is still paging.
  await assert.rejects(fresh.getGroups(), (error: any) => error.response.status === 429);
  pause.pause('fresh-1', 30);
  groupsFailed();
  const [agents] = await Promise.allSettled([agentsRead]);
  assert.equal(agents.status, 'rejected');
  assert.match(String((agents as PromiseRejectedResult).reason.message), /Freshworks site is rate limited/);
  assert.deepEqual(requested.sort(), ['/api/v2/agents#1', '/api/v2/groups#1'], 'no second agents page');

  await assert.rejects(fresh.getDepartments(), /rate limited/);
  assert.equal(requested.length, 2, 'a read started during the pause sends nothing');
});

test('Freshdesk does not request department metadata', async () => {
  const fresh = createClient('freshdesk');
  (fresh as any).client = { get: async (path: string) => assert.fail(`Unexpected request to ${path}`) };
  assert.deepEqual(await fresh.getDepartments(), { items: [], truncated: false });
});

test('companies are read page by page on Freshdesk and never requested from Freshservice', async () => {
  const desk = createClient('freshdesk');
  const pages: any[] = [];
  (desk as any).client = { get: async (url: string, { params }: any) => {
    assert.equal(url, '/api/v2/companies');
    pages.push(params);
    return { data: Array.from({ length: params.page === 1 ? 100 : 2 }, (_, i) => ({ id: params.page * 1000 + i })), headers: {} };
  } };
  const list = await desk.getCompanies();
  assert.equal(list.items.length, 102);
  assert.equal(list.truncated, false);
  assert.deepEqual(pages, [{ page: 1, per_page: 100 }, { page: 2, per_page: 100 }]);

  const service = createClient('freshservice');
  (service as any).client = { get: async (path: string) => assert.fail(`Unexpected request to ${path}`) };
  assert.deepEqual(await service.getCompanies(), { items: [], truncated: false });
});

test('createTicket sends the product of the rule, which a mapped product replaces', async () => {
  const desk = new FreshClient({ platform: 'freshdesk', domain: 'test.freshdesk.com', apiKey: 'k', serviceAgentId: 9 });
  const bodies: any[] = [];
  (desk as any).client = { post: async (_url: string, body: any) => { bodies.push(body); return { data: { id: bodies.length } }; } };
  await desk.createTicket({ subject: 's', description: 'd', productId: 6 });
  await desk.createTicket({ subject: 's', description: 'd', productId: 6, standardFields: { product_id: 'Other (ID: 7)' } });
  await desk.createTicket({ subject: 's', description: 'd', productId: null as any });
  assert.deepEqual(bodies.map(body => body.product_id), [6, 7, undefined]);
  assert.equal('product_id' in bodies[2], false);
});

test('metadata lists read every page of 100 until a short page, with the page and per_page parameters', async () => {
  const fresh = createClient('freshservice');
  const requests: Array<{ url: string; params: any }> = [];
  const sizes: Record<number, number> = { 1: 100, 2: 100, 3: 7 };
  (fresh as any).client = {
    get: async (url: string, config: any) => {
      requests.push({ url, params: config?.params });
      const page = config.params.page;
      return { data: { groups: Array.from({ length: sizes[page] }, (_, i) => ({ id: page * 1000 + i })) } };
    }
  };
  const groups = await fresh.getGroups();
  assert.equal(groups.items.length, 207);
  assert.equal(groups.truncated, false);
  assert.deepEqual(requests, [1, 2, 3].map(page => ({ url: '/api/v2/groups', params: { page, per_page: 100 } })));
});

test('metadata lists stop at 50 full pages and say they are truncated; a 403 on a later page gives an empty list', async () => {
  const fresh = createClient('freshservice');
  let calls = 0;
  (fresh as any).client = { get: async () => { calls++; return { data: { agents: Array.from({ length: 100 }, (_, i) => ({ id: i })) } }; } };
  const agents = await fresh.getAgents();
  assert.equal(calls, 50);
  assert.equal(agents.items.length, 5000);
  assert.equal(agents.truncated, true);

  const forbidden = createClient('freshservice');
  (forbidden as any).client = {
    get: async (_url: string, config: any) => {
      if (config.params.page === 2) throw { response: { status: 403 } };
      return { data: { departments: Array.from({ length: 100 }, (_, i) => ({ id: i })) } };
    }
  };
  assert.deepEqual(await forbidden.getDepartments(), { items: [], truncated: false });
});

test('a slow metadata read is shared however long it takes, and is reused for 60 seconds from its end', async t => {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const fresh = createClient('freshservice');
  let calls = 0;
  let release!: () => void;
  (fresh as any).client = {
    get: async () => {
      calls++;
      if (calls === 1) await new Promise<void>(resolve => { release = resolve; });
      return { data: { groups: [{ id: calls }] } };
    }
  };
  const first = fresh.getGroups();
  now += 90_000; // paced paging can outlast the TTL
  const second = fresh.getGroups();
  assert.equal(second, first, 'the running read is shared, not started again');
  release();
  await first;
  now += 59_999;
  assert.equal(fresh.getGroups(), first, 'the TTL counts from the end of the read');
  now += 1;
  assert.deepEqual((await fresh.getGroups()).items, [{ id: 2 }]);
  assert.equal(calls, 2);
});

test('metadata lists are reused for 60 seconds, shared while loading, and a failed read is not cached', async t => {
  let now = 9_000_000;
  t.mock.method(Date, 'now', () => now);
  const fresh = createClient('freshservice');
  let calls = 0;
  let fail = false;
  (fresh as any).client = {
    get: async () => {
      calls++;
      if (fail) throw { response: { status: 503 } };
      return { data: { groups: [{ id: calls }] } };
    }
  };
  const [first, concurrent] = await Promise.all([fresh.getGroups(), fresh.getGroups()]);
  assert.equal(calls, 1, 'parallel loads share one read');
  assert.equal(concurrent, first);
  now += 59_999;
  assert.equal(await fresh.getGroups(), first);
  assert.equal(calls, 1);
  assert.deepEqual((await fresh.getAgents()).items, [], 'each catalogue has its own entry');
  assert.equal(calls, 2);

  now += 1;
  fail = true;
  await assert.rejects(fresh.getGroups(), (error: any) => error.response.status === 503);
  fail = false;
  assert.deepEqual((await fresh.getGroups()).items, [{ id: 4 }], 'the failure was not cached');
  assert.equal(calls, 4);
});

test('getTicketFields rethrows non-403/404 errors from either request', async () => {
  const fresh = createClient('freshservice');
  (fresh as any).client = { get: async () => { throw { response: { status: 500 } }; } };
  await assert.rejects(fresh.getTicketFields(), (error: any) => error.response.status === 500);
  (fresh as any).client = { get: async (url: string) => { throw { response: { status: url.endsWith('ticket_form_fields') ? 404 : 500 } }; } };
  await assert.rejects(fresh.getTicketFields(), (error: any) => error.response.status === 500);
  (fresh as any).client = { get: async () => { throw { response: { status: 403 } }; } };
  assert.deepEqual(await fresh.getTicketFields(), []);
});

test('getConversations stops with an error when every page is full', async () => {
  const fresh = createClient('freshservice');
  let calls = 0;
  (fresh as any).client = { get: async () => { calls++; return { data: { conversations: Array.from({ length: 30 }, (_, i) => ({ id: i })) } }; } };
  await assert.rejects(fresh.getConversations(1), /exceeded the page limit/);
  assert.equal(calls, 100);
});

test('getTicket requests tags for Freshservice only, and no conversations (JFSHD-197)', async () => {
  for (const [platform, params] of [['freshservice', { include: 'tags' }], ['freshdesk', {}]] as const) {
    const fresh = createClient(platform);
    const requests: any[] = [];
    (fresh as any).client = { get: async (url: string, config: any) => { requests.push({ url, params: config?.params }); return { data: { ticket: { id: 7, tags: ['escalate'] } } }; } };
    const ticket = await fresh.getTicket(7);
    assert.deepEqual(requests, [{ url: '/api/v2/tickets/7', params }]);
    assert.deepEqual(ticket.tags, ['escalate']);
  }
});

test('addNote sends text, privacy and multiple attachments in one multipart request', async () => {
  const fresh = createClient();
  const calls: any[] = [];
  (fresh as any).client = { post: async (...args: any[]) => { calls.push(args); return { data: { conversation: { id: 88 } } }; } };
  const result = await fresh.addNote(36, '<p>comment with picture</p>', false, [
    { filename: 'screen.png', buffer: Buffer.from('image-one') },
    { filename: 'other.png', buffer: Buffer.from('image-two') }
  ]);
  assert.equal(result.id, 88);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/api/v2/tickets/36/notes');
  assert.match(calls[0][2].headers['content-type'], /multipart\/form-data; boundary=/);
  const body = calls[0][1].getBuffer().toString();
  assert.match(body, /name="body"\r\n\r\n<p>comment with picture<\/p>/);
  assert.match(body, /name="private"\r\n\r\nfalse/);
  assert.match(body, /name="attachments\[\]"; filename="screen.png"/);
  assert.match(body, /name="attachments\[\]"; filename="other.png"/);
});

test('updateNote sends multipart with body and attachments[] only when files are given', async () => {
  const fresh = createClient('freshdesk');
  const calls: any[] = [];
  (fresh as any).client = { put: async (...args: any[]) => { calls.push(args);
    return { data: { id: 55, private: false, attachments: calls.length === 1 ? [{ id: 7, name: 'screen.png' }] : [] } }; } };
  const result = await fresh.updateNote(55, '<p>edited</p>', [{ filename: 'screen.png', buffer: Buffer.from('image-one') }]);
  assert.deepEqual(result.attachments, [{ id: 7, name: 'screen.png' }]);
  assert.equal(calls[0][0], '/api/v2/conversations/55');
  assert.match(calls[0][2].headers['content-type'], /multipart\/form-data; boundary=/);
  const body = calls[0][1].getBuffer().toString();
  assert.match(body, /name="body"\r\n\r\n<p>edited<\/p>/);
  assert.match(body, /name="attachments\[\]"; filename="screen.png"/);
  assert.doesNotMatch(body, /name="private"/);

  await fresh.updateNote(55, '<p>plain</p>');
  await fresh.updateNote(55, '<p>plain</p>', []);
  assert.deepEqual(calls.slice(1), [['/api/v2/conversations/55', { body: '<p>plain</p>' }], ['/api/v2/conversations/55', { body: '<p>plain</p>' }]]);
});

test('getUserDisplayName uses the agent, falls back to the requester on 404 and caches every result', async () => {
  const fresh = createClient();
  const urls: string[] = [];
  const notFound = () => Object.assign(new Error('nf'), { response: { status: 404 } });
  (fresh as any).client = { get: async (url: string) => {
    urls.push(url);
    if (url === '/api/v2/agents/1') return { data: { agent: { first_name: ' Ada ', last_name: 'Agent', email: 'a@x.test' } } };
    if (url === '/api/v2/requesters/2') return { data: { requester: { first_name: 'Rita', last_name: '', primary_email: 'r@x.test' } } };
    if (url === '/api/v2/requesters/3') return { data: { requester: { first_name: '', primary_email: 'only@x.test' } } };
    throw notFound();
  } };
  assert.equal(await fresh.getUserDisplayName(1), 'Ada Agent');
  assert.equal(await fresh.getUserDisplayName(2), 'Rita');
  assert.equal(await fresh.getUserDisplayName(3), 'only@x.test');
  assert.equal(await fresh.getUserDisplayName(4), null);
  const before = urls.length;
  for (const id of [1, 2, 3, 4]) await fresh.getUserDisplayName(id);
  assert.equal(urls.length, before);
  assert.deepEqual(urls.slice(0, 3), ['/api/v2/agents/1', '/api/v2/agents/2', '/api/v2/requesters/2']);
});

test('getUserDisplayName on Freshdesk reads agent.contact.name, falls back to the contact on 404 and caches every result (JFSHD-191)', async () => {
  const desk = createClient('freshdesk', 'company.freshdesk.com');
  const urls: string[] = [];
  // Freshdesk answers with the bare record: an agent holds its name and e-mail in `contact`, a contact at the top level.
  const users: Record<string, unknown> = {
    '/api/v2/agents/1': { id: 1, type: 'support_agent', contact: { name: ' Ada Agent ', email: 'ada@x.test' } },
    '/api/v2/agents/2': { id: 2, type: 'support_agent', contact: { name: null, email: 'mail-only@x.test' } },
    '/api/v2/contacts/3': { id: 3, name: 'Rita Requester', email: 'rita@x.test' },
    '/api/v2/contacts/4': { id: 4, name: '', email: 'only@x.test' }
  };
  (desk as any).client = { get: async (url: string) => {
    urls.push(url);
    if (!(url in users)) throw Object.assign(new Error('nf'), { response: { status: 404 } });
    return { data: users[url] };
  } };
  for (const [id, name] of [[1, 'Ada Agent'], [2, 'mail-only@x.test'], [3, 'Rita Requester'], [4, 'only@x.test'], [5, null]] as const) {
    assert.equal(await desk.getUserDisplayName(id), name, `user ${id}`);
  }
  const requested = ['/api/v2/agents/1', '/api/v2/agents/2', '/api/v2/agents/3', '/api/v2/contacts/3', '/api/v2/agents/4', '/api/v2/contacts/4', '/api/v2/agents/5', '/api/v2/contacts/5'];
  assert.deepEqual(urls, requested, 'the contact is read only when there is no such agent');
  for (const id of [1, 2, 3, 4, 5]) await desk.getUserDisplayName(id);
  assert.deepEqual(urls, requested, 'every result is cached, a missing user too');
});

test('userLookupForbidden tells a user the connection may not read (HTTP 403) from a missing or named one', async () => {
  const fresh = createClient();
  const status = (code: number) => Object.assign(new Error(String(code)), { response: { status: code } });
  (fresh as any).client = { get: async (url: string) => {
    if (url === '/api/v2/agents/1') return { data: { agent: { first_name: 'Ada' } } };
    if (url.endsWith('/2')) throw status(403);
    throw status(404);
  } };
  assert.equal(fresh.userLookupForbidden(1), false, 'nothing looked up yet');
  assert.equal(await fresh.getUserDisplayName(1), 'Ada');
  assert.equal(await fresh.getUserDisplayName(2), null);
  assert.equal(await fresh.getUserDisplayName(3), null);
  assert.equal(fresh.userLookupForbidden(1), false);
  assert.equal(fresh.userLookupForbidden(2), true);
  assert.equal(fresh.userLookupForbidden(3), false);
});

test('getUserDisplayName propagates unexpected errors without caching them', async () => {
  const fresh = createClient();
  let calls = 0;
  (fresh as any).client = { get: async () => { calls++; throw Object.assign(new Error('down'), { response: { status: 500 } }); } };
  await assert.rejects(fresh.getUserDisplayName(1), /down/);
  await assert.rejects(fresh.getUserDisplayName(1), /down/);
  assert.equal(calls, 2);
});

test('getUserDisplayName expires cached entries after TTL and caps cache at 500 entries', async t => {
  const fresh = createClient();
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  (fresh as any).client = {
    get: async (url: string) => {
      calls++;
      const id = url.split('/').pop();
      return { data: { agent: { first_name: 'User', last_name: id } } };
    }
  };

  assert.equal(await fresh.getUserDisplayName(1), 'User 1');
  assert.equal(await fresh.getUserDisplayName(1), 'User 1');
  assert.equal(calls, 1);

  // Advance past 5-minute TTL -> re-fetches
  now += 5 * 60 * 1000 + 1;
  assert.equal(await fresh.getUserDisplayName(1), 'User 1');
  assert.equal(calls, 2);

  // Insert 500 more distinct IDs -> oldest entry (id=1) is evicted so cache size stays <= 500
  for (let id = 2; id <= 501; id++) {
    await fresh.getUserDisplayName(id);
  }
  assert.equal((fresh as any).userNames.size, 500);
  const callsBefore = calls;
  assert.equal(await fresh.getUserDisplayName(1), 'User 1');
  assert.equal(calls, callsBefore + 1);
});

test('createTicket omits null departmentId/groupId and strips blank email/requester_id before serviceAgentId fallback', async () => {
  const bodies: any[] = [];
  const fresh = new FreshClient({ platform: 'freshservice', domain: 'example.invalid', apiKey: 'test', serviceAgentId: 77 });
  (fresh as any).client = {
    post: async (_url: string, body: any) => {
      bodies.push(body);
      return { data: { ticket: { id: bodies.length } } };
    }
  };

  await fresh.createTicket({
    subject: 'S1',
    description: 'D1',
    departmentId: null as any,
    groupId: null as any,
    responderId: null as any,
    email: ''
  });
  assert.equal('department_id' in bodies[0], false);
  assert.equal('group_id' in bodies[0], false);
  assert.equal('responder_id' in bodies[0], false);
  assert.equal('email' in bodies[0], false);
  assert.equal(bodies[0].requester_id, 77);

  await fresh.createTicket({
    subject: 'S2',
    description: 'D2',
    standardFields: { email: '   ', requester_id: '' }
  });
  assert.equal('email' in bodies[1], false);
  assert.equal(bodies[1].requester_id, 77);

  await fresh.createTicket({
    subject: 'S3',
    description: 'D3',
    standardFields: { email: 'req@example.com', requester_id: '' }
  });
  assert.equal(bodies[2].email, 'req@example.com');
  assert.equal('requester_id' in bodies[2], false);
});


test('assertFreshTicketTypeCanCreate, getAttachmentPageUrl, and malformed URL normalization', () => {
  assertFreshTicketTypeCanCreate('freshservice', undefined);
  assertFreshTicketTypeCanCreate('freshservice', '');
  assertFreshTicketTypeCanCreate('freshservice', ' Incident ');
  assertFreshTicketTypeCanCreate('freshdesk', 'Question');
  assert.throws(() => assertFreshTicketTypeCanCreate('freshservice', 123), (err: any) => err.status === 400 && /must be a string/.test(err.message));
  assert.throws(() => assertFreshTicketTypeCanCreate('freshservice', 'Service Request'), (err: any) => err.status === 400 && /catalog item/.test(err.message));

  const malformed = new FreshClient({ platform: 'freshservice', domain: 'https://[invalid/', apiKey: 'k' });
  assert.equal((malformed as any).baseUrl, 'https://[invalid');

  const service = createClient('freshservice', 'it.example.com');
  assert.equal(service.getAttachmentPageUrl(42), 'https://it.example.com/helpdesk/attachments/42');
  assert.equal(service.getAttachmentPageUrl(0), null);
  assert.equal(service.getAttachmentPageUrl(-5), null);
  assert.equal(service.getAttachmentPageUrl(1.5), null);

  const desk = createClient('freshdesk', 'desk.example.com');
  assert.equal(desk.getAttachmentPageUrl(42), 'https://desk.example.com/helpdesk/attachments/42');
  assert.equal(desk.getAttachmentPageUrl(0), null);
  assert.equal(desk.getAttachmentPageUrl(-5), null);
  assert.equal(desk.getAttachmentPageUrl(1.5), null);
});

test('testConnection fallback chain and formatErrorMessage branches', async t => {
  await t.test('falls back through secondary fields endpoint and tickets endpoint on 404s', async () => {
    const fresh = createClient('freshservice');
    (fresh as any).client = {
      get: async (url: string) => {
        if (url === '/api/v2/ticket_fields') return { data: { ticket_fields: [{ id: 1 }] } };
        throw { response: { status: 404 } };
      }
    };
    const fromFallback = await fresh.testConnection();
    assert.equal(fromFallback.success, true);

    (fresh as any).client = {
      get: async (url: string, cfg?: any) => {
        if (url === '/api/v2/tickets') {
          assert.deepEqual(cfg?.params, { per_page: 1 });
          return { data: { tickets: [] } };
        }
        throw { response: { status: 404 } };
      }
    };
    const fromTickets = await fresh.testConnection();
    assert.equal(fromTickets.success, true);
  });

  await t.test('formats 403, Freshdesk 404, network codes, structured payloads, and fallback messages', async () => {
    const desk = createClient('freshdesk', 'desk.example.com');
    (desk as any).client = {
      get: async () => { throw { response: { status: 404 } }; }
    };
    const desk404 = await desk.testConnection();
    assert.equal(desk404.success, false);
    assert.match(desk404.error!, /Freshdesk/);

    const fresh = createClient('freshservice', 'svc.example.com');
    (fresh as any).client = {
      get: async () => { throw { response: { status: 403 } }; }
    };
    const err403 = await fresh.testConnection();
    assert.match(err403.error!, /HTTP 403/);

    const cases: Array<{ err: any; pattern: RegExp }> = [
      { err: { code: 'ENOTFOUND' }, pattern: /could not be resolved/ },
      { err: { code: 'ECONNREFUSED' }, pattern: /Connection refused/ },
      { err: { message: 'fallback', response: { status: 400, data: 'short error text' } }, pattern: /^short error text$/ },
      { err: { message: 'long fallback', response: { status: 400, data: 'x'.repeat(250) } }, pattern: /^long fallback$/ },
      { err: { response: { status: 422, data: { description: 'Validation failed' } } }, pattern: /^Validation failed$/ },
      { err: { response: { status: 500, data: { message: 'Server message' } } }, pattern: /^Server message$/ },
      { err: { response: { status: 400, data: { errors: [{ message: 'Bad field' }, 'Extra'] } } }, pattern: /^Bad field, Extra$/ },
      { err: {}, pattern: /^Unknown network error$/ }
    ];

    for (const { err, pattern } of cases) {
      (fresh as any).client = {
        get: async (url: string) => {
          if (url === '/api/v2/agents/me') throw { response: { status: 404 } };
          throw err;
        }
      };
      const res = await fresh.testConnection();
      assert.equal(res.success, false);
      assert.match(res.error!, pattern);
    }

    // Also cover non-404 error on secondary fallback endpoint
    (fresh as any).client = {
      get: async (url: string) => {
        if (url === '/api/v2/agents/me' || url === '/api/v2/ticket_form_fields') throw { response: { status: 404 } };
        throw { response: { status: 502, data: { message: 'Bad Gateway' } } };
      }
    };
    const fbErr = await fresh.testConnection();
    assert.equal(fbErr.success, false);
    assert.equal(fbErr.error, 'Bad Gateway');
  });
});

test('getAgents, getDepartments, getGroups, and getTicket handle wrapped, bare array, and empty payloads', async () => {
  const fresh = createClient('freshservice');
  (fresh as any).client = {
    get: async (url: string) => {
      if (url === '/api/v2/agents') return { data: { agents: [{ id: 1 }] } };
      if (url === '/api/v2/departments') return { data: [{ id: 2 }] };
      if (url === '/api/v2/groups') return { data: {} };
      if (url === '/api/v2/tickets/99') return { data: { id: 99, subject: 'Bare ticket' } };
      throw new Error(`Unexpected ${url}`);
    }
  };

  assert.deepEqual(await fresh.getAgents(), { items: [{ id: 1 }], truncated: false });
  assert.deepEqual(await fresh.getDepartments(), { items: [{ id: 2 }], truncated: false });
  assert.deepEqual(await fresh.getGroups(), { items: [], truncated: false });
  assert.deepEqual(await fresh.getTicket(99), { id: 99, subject: 'Bare ticket' });

  const missing = createClient('freshservice');
  (missing as any).client = { get: async () => { throw { response: { status: 404 } }; } };
  assert.deepEqual(await missing.getDepartments(), { items: [], truncated: false });
  assert.deepEqual(await missing.getGroups(), { items: [], truncated: false });
});

test('createTicket covers Freshservice, Freshdesk, validation, normalization, and requester checks', async () => {
  const bodies: any[] = [];
  const fresh = new FreshClient({ platform: 'freshservice', domain: 'svc.example.com', apiKey: 'k' });
  (fresh as any).client = {
    post: async (url: string, body: any) => {
      assert.equal(url, '/api/v2/tickets');
      bodies.push(body);
      return { data: { id: bodies.length, subject: body.subject } };
    }
  };

  const created = await fresh.createTicket({
    subject: 'Incident 1',
    description: '<p>Body</p>',
    email: 'req@example.com',
    responderId: '12 (ID: 12)' as any,
    departmentId: 34,
    groupId: 56,
    status: 3,
    priority: 4,
    ticketType: 'Incident',
    standardFields: { type: 'incident', impact: 2 },
    customFields: { cf_env: 'prod' }
  });
  assert.equal(created.id, 1);
  assert.equal('type' in bodies[0], false); // stripped on Freshservice
  assert.equal(bodies[0].responder_id, 12);
  assert.equal(bodies[0].department_id, 34);
  assert.equal(bodies[0].group_id, 56);
  assert.equal(bodies[0].impact, 2);
  assert.deepEqual(bodies[0].custom_fields, { cf_env: 'prod' });

  // standardFields.requester_id satisfies requester check without serviceAgentId
  await fresh.createTicket({
    subject: 'Incident 2',
    description: 'Body 2',
    standardFields: { requester_id: '88' }
  });
  assert.equal(bodies[1].requester_id, 88);

  // Validation errors
  await assert.rejects(
    fresh.createTicket({ subject: 'X', description: 'Y', ticketType: 'Incident', standardFields: { type: 'Problem' } }),
    (err: any) => err.status === 400 && /conflicts/.test(err.message)
  );
  await assert.rejects(
    fresh.createTicket({ subject: 'X', description: 'Y', ticketType: 'Service Request', email: 'a@b.c' }),
    (err: any) => err.status === 400 && /catalog item/.test(err.message)
  );
  await assert.rejects(
    fresh.createTicket({ subject: 'X', description: 'Y' }),
    (err: any) => err.status === 400 && /service agent ID is not configured/.test(err.message)
  );
  await assert.rejects(
    fresh.createTicket({ subject: 'X', description: 'Y', email: 'a@b.c', responderId: -1 }),
    (err: any) => err.status === 400 && /positive integer/.test(err.message)
  );

  // Freshdesk preserves ticket type
  const desk = createClient('freshdesk', 'desk.example.com');
  let deskPayload: any;
  (desk as any).client = {
    post: async (_url: string, body: any) => {
      deskPayload = body;
      return { data: { id: 500 } };
    }
  };
  await desk.createTicket({
    subject: 'Question',
    description: 'Help',
    email: 'cust@example.com',
    ticketType: 'Question'
  });
  assert.equal(deskPayload.type, 'Question');
  assert.equal(deskPayload.status, 2);
  assert.equal(deskPayload.priority, 2);
});

test('updateTicket handles bypass_mandatory per platform, field mapping, and response shapes', async () => {
  const freshCalls: any[] = [];
  const fresh = createClient('freshservice');
  (fresh as any).client = {
    put: async (url: string, body: any, config?: any) => {
      freshCalls.push({ url, body, config });
      return { data: freshCalls.length === 1 ? { ticket: { id: 10 } } : { id: 10 } };
    }
  };

  const r1 = await fresh.updateTicket(10, {
    subject: 'New',
    description: 'Desc',
    status: 4,
    priority: 3,
    responderId: 77,
    customFields: { cf_a: '1' },
    tags: ['sync']
  }, { bypassMandatory: true });
  assert.deepEqual(r1, { id: 10 });
  assert.deepEqual(freshCalls[0].config, { params: { bypass_mandatory: true } });
  assert.deepEqual(freshCalls[0].body, {
    subject: 'New',
    description: 'Desc',
    status: 4,
    priority: 3,
    responder_id: 77,
    custom_fields: { cf_a: '1' },
    tags: ['sync']
  });

  await fresh.updateTicket(10, { customFields: {} });
  assert.equal(freshCalls[1].config, undefined);
  assert.equal('custom_fields' in freshCalls[1].body, false);

  const deskCalls: any[] = [];
  const desk = createClient('freshdesk');
  (desk as any).client = {
    put: async (url: string, body: any, config?: any) => {
      deskCalls.push({ url, body, config });
      return { data: { id: 20 } };
    }
  };
  // Freshdesk answers with the bare ticket; the sync stores it as the pair's baseline.
  assert.deepEqual(await desk.updateTicket(20, { status: 5 }, { bypassMandatory: true }), { id: 20 });
  assert.equal(deskCalls[0].config, undefined);
});

test('getUpdatedTickets lists Freshdesk by creation time only when asked to, and sends Freshservice only the order_by polling asks for (JFSHD-195)', async () => {
  for (const platform of ['freshservice', 'freshdesk'] as const) {
    const client = createClient(platform);
    const params: any[] = [];
    (client as any).client = { get: async (_url: string, cfg: any) => { params.push(cfg.params); return { data: platform === 'freshdesk' ? [] : { tickets: [] } }; } };
    await client.getUpdatedTickets('2026-01-01T00:00:00Z', 3, { orderBy: 'created_at' });
    await client.getUpdatedTickets('2026-01-01T00:00:00Z', 3);
    await client.getUpdatedTickets('2026-01-01T00:00:00Z', 3, {});
    await client.getUpdatedTickets('2026-01-01T00:00:00Z', 3, { orderBy: 'updated_at', perPage: 100 });
    const polling = { updated_since: '2026-01-01T00:00:00Z', page: 3, per_page: 30, order_type: 'asc', ...(platform === 'freshdesk' ? { order_by: 'updated_at' } : {}) };
    assert.deepEqual(params, [
      { updated_since: '2026-01-01T00:00:00Z', page: 3, per_page: 30, order_type: 'asc', ...(platform === 'freshdesk' ? { order_by: 'created_at' } : {}) },
      polling,
      polling,
      { ...polling, per_page: 100, order_by: 'updated_at' },
    ], platform);
  }
});

test('getUpdatedTickets asks for descriptions only on Freshdesk and only when a caller reads them (JFSHD-197)', async () => {
  for (const platform of ['freshservice', 'freshdesk'] as const) {
    const client = createClient(platform);
    const includes: unknown[] = [];
    (client as any).client = { get: async (_url: string, cfg: any) => { includes.push('include' in cfg.params ? cfg.params.include : 'not sent'); return { data: { tickets: [] } }; } };
    for (const includeDescription of [true, false, undefined]) await client.getUpdatedTickets('2026-01-01T00:00:00Z', 1, { includeDescription });
    assert.deepEqual(includes, [platform === 'freshdesk' ? 'description' : 'not sent', 'not sent', 'not sent'], platform);
  }
});

test('getUpdatedTickets and filterTickets validate responses and pass platform params', async () => {
  const fresh = createClient('freshservice');
  (fresh as any).client = {
    get: async (_url: string, cfg: any) => {
      assert.deepEqual(cfg.params, { updated_since: '2026-01-01T00:00:00Z', page: 1, per_page: 30, order_type: 'asc' });
      return { data: { tickets: [{ id: 1 }] } };
    }
  };
  assert.deepEqual(await fresh.getUpdatedTickets('2026-01-01T00:00:00Z'), [{ id: 1 }]);

  const desk = createClient('freshdesk');
  (desk as any).client = {
    get: async (_url: string, cfg: any) => {
      assert.equal(cfg.params.order_by, 'updated_at');
      assert.equal(cfg.params.page, 2);
      return { data: [{ id: 2 }] };
    }
  };
  assert.deepEqual(await desk.getUpdatedTickets('2026-01-01T00:00:00Z', 2), [{ id: 2 }]);

  (desk as any).client = { get: async () => ({ data: { unexpected: true } }) };
  await assert.rejects(desk.getUpdatedTickets('2026-01-01T00:00:00Z'), /Invalid Freshworks ticket listing response/);

  (fresh as any).client = { get: async () => ({ data: {} }) };
  await assert.rejects(fresh.filterTickets(''), /Invalid Freshworks ticket listing response/);
  await assert.rejects(fresh.filterTickets('department_id:5'), /Invalid Freshworks filtered ticket response/);
  await assert.rejects(fresh.filterTickets('"status:2"'), /Invalid Freshworks filtered ticket response/);

  (fresh as any).client = {
    get: async (_url: string, cfg: any) => {
      assert.equal(cfg.params.query, '"status:2"');
      return { data: { tickets: [{ id: 9 }], total: 1 } };
    }
  };
  assert.deepEqual(await fresh.filterTickets('"status:2"'), { tickets: [{ id: 9 }], total: 1, pageSize: 30 });
});

test('addNote without attachments, updateNote, getConversations pagination, and addAttachmentAsNote', async () => {
  const fresh = createClient('freshservice');
  const calls: any[] = [];
  let convPage = 0;
  (fresh as any).client = {
    post: async (url: string, body: any, cfg?: any) => {
      calls.push({ method: 'POST', url, body, cfg });
      return { data: calls.length === 1 ? { id: 101 } : { conversation: { id: 102 } } };
    },
    put: async (url: string, body: any) => {
      calls.push({ method: 'PUT', url, body });
      return { data: calls.length === 3 ? { conversation: { id: 55, body: body.body } } : { id: 56, body: body.body } };
    },
    get: async (_url: string, cfg: any) => {
      convPage++;
      assert.equal(cfg.params.page, convPage);
      assert.equal(cfg.params.per_page, 30);
      return {
        data: convPage === 1
          ? { conversations: Array.from({ length: 30 }, (_, i) => ({ id: i + 1 })) }
          : Array.from({ length: 4 }, (_, i) => ({ id: 31 + i }))
      };
    }
  };

  assert.deepEqual(await fresh.addNote(12, '<p>plain</p>'), { id: 101 });
  assert.deepEqual(calls[0].body, { body: '<p>plain</p>', private: true });

  const att = await fresh.addAttachmentAsNote(12, 'doc.pdf', Buffer.from('pdf-bytes'));
  assert.deepEqual(att, { conversation: { id: 102 } });
  const formText = calls[1].body.getBuffer().toString();
  assert.match(formText, /Attachment synced from Jira/);
  assert.match(formText, /name="private"\r\n\r\ntrue/);
  assert.match(formText, /filename="doc\.pdf"/);

  assert.deepEqual(await fresh.updateNote(55, '<p>edited</p>'), { id: 55, body: '<p>edited</p>' });
  assert.deepEqual(await fresh.updateNote(56, '<p>edited2</p>'), { id: 56, body: '<p>edited2</p>' });
  assert.equal(calls[2].url, '/api/v2/conversations/55');

  const convs = await fresh.getConversations(12);
  assert.equal(convs.length, 34);

  (fresh as any).client = { get: async () => ({ data: { conversations: 'bad' } }) };
  await assert.rejects(fresh.getConversations(12), /Invalid Freshworks conversation listing response/);
});

test('downloadAttachment downloads over loopback HTTP with Basic auth and blocks allowCredentialed: false', async t => {
  let seenAuth: string | undefined;
  const server = http.createServer((req, res) => {
    seenAuth = req.headers.authorization;
    res.writeHead(200);
    res.end(Buffer.from('fresh-bytes'));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });

  const { port } = server.address() as AddressInfo;
  const fresh = new FreshClient({ platform: 'freshservice', domain: `http://127.0.0.1:${port}`, apiKey: 'fresh-key' });
  const buf = await fresh.downloadAttachment('/api/v2/attachments/77');
  assert.equal(buf.toString(), 'fresh-bytes');
  assert.equal(seenAuth, `Basic ${Buffer.from('fresh-key:X').toString('base64')}`);

  await assert.rejects(
    fresh.downloadAttachment('/api/v2/attachments/77', { allowCredentialed: false }),
    /Attachment URL rejected/
  );
});

test('getTicketFields supports Freshdesk, 404 fallback, 403/404 empty fallback, and defaults', async () => {
  const desk = createClient('freshdesk');
  (desk as any).client = {
    get: async (url: string) => {
      if (url === '/api/v2/ticket_fields') throw { response: { status: 404 } };
      assert.equal(url, '/api/v2/ticket_form_fields');
      return { data: [{ id: 9, type: 'custom_dropdown' }] };
    }
  };
  const fields = await desk.getTicketFields();
  assert.deepEqual(fields, [{ id: 9, name: '9', label: undefined, type: 'custom_dropdown' }]);

  const fresh = createClient('freshservice');
  (fresh as any).client = {
    get: async () => { throw { response: { status: 404 } }; }
  };
  assert.deepEqual(await fresh.getTicketFields(), []);
});

test('createTask, updateTask, and getTasks handle payloads, pagination, invalid payloads, and page cap', async () => {
  const fresh = createClient('freshservice');
  const calls: any[] = [];
  (fresh as any).client = {
    post: async (url: string, body: any) => {
      calls.push({ method: 'POST', url, body });
      return { data: calls.length === 1 ? { task: { id: 1 } } : { id: 2 } };
    },
    put: async (url: string, body: any) => {
      calls.push({ method: 'PUT', url, body });
      return { data: calls.length === 3 ? { task: { id: 1, title: 'Updated' } } : { id: 2, status: 3 } };
    }
  };

  assert.deepEqual(await fresh.createTask(10, { title: 'Minimal' }), { id: 1 });
  assert.deepEqual(calls[0], { method: 'POST', url: '/api/v2/tickets/10/tasks', body: { title: 'Minimal', status: 1 } });

  assert.deepEqual(await fresh.createTask(10, {
    title: 'Full',
    description: 'Details',
    status: 2,
    dueDate: '2026-12-01T00:00:00Z',
    agentId: 11,
    groupId: 22
  }), { id: 2 });
  assert.deepEqual(calls[1].body, {
    title: 'Full',
    status: 2,
    description: 'Details',
    due_date: '2026-12-01T00:00:00Z',
    agent_id: 11,
    group_id: 22
  });

  assert.deepEqual(await fresh.updateTask(10, 1, { title: 'Updated' }), { id: 1, title: 'Updated' });
  assert.deepEqual(calls[2], { method: 'PUT', url: '/api/v2/tickets/10/tasks/1', body: { title: 'Updated' } });

  assert.deepEqual(await fresh.updateTask(10, 2, { status: 3 }), { id: 2, status: 3 });
  assert.deepEqual(calls[3], { method: 'PUT', url: '/api/v2/tickets/10/tasks/2', body: { status: 3 } });

  // getTasks multi-page pagination (30 + 3)
  let taskPage = 0;
  (fresh as any).client = {
    get: async (url: string, cfg: any) => {
      taskPage++;
      assert.equal(url, '/api/v2/tickets/10/tasks');
      assert.deepEqual(cfg.params, { page: taskPage, per_page: 30 });
      return {
        data: taskPage === 1
          ? { tasks: Array.from({ length: 30 }, (_, i) => ({ id: i + 1 })) }
          : Array.from({ length: 3 }, (_, i) => ({ id: 31 + i }))
      };
    }
  };
  assert.equal((await fresh.getTasks(10)).length, 33);

  // Invalid task payload
  (fresh as any).client = { get: async () => ({ data: { tasks: 'invalid' } }) };
  await assert.rejects(fresh.getTasks(10), /Invalid Freshworks task listing response/);

  // 1000-page cap
  let capCalls = 0;
  (fresh as any).client = {
    get: async () => {
      capCalls++;
      return { data: { tasks: Array.from({ length: 30 }, (_, i) => ({ id: i })) } };
    }
  };
  await assert.rejects(fresh.getTasks(10), /exceeded recovery page limit/);
  assert.equal(capCalls, 1000);
});

test('a paced client spaces requests from the rate-limit headers, holds the site when the budget is used up and tags errors', async t => {
  const server = http.createServer((req, res) => {
    if (req.url?.startsWith('/api/v2/tickets/3')) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Ratelimit-Total': '100', 'X-RateLimit-Remaining': '0' });
      res.end(JSON.stringify({ ticket: { id: 3 } }));
      return;
    }
    if (req.url?.startsWith('/api/v2/tickets/2')) {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '30', 'X-Ratelimit-Total': '100', 'X-RateLimit-Remaining': '0' });
      res.end('{}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'X-Ratelimit-Total': '100', 'X-RateLimit-Remaining': '10' });
    res.end(JSON.stringify({ ticket: { id: 1 } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const { port } = server.address() as AddressInfo;
  let clock = 1_000_000;
  const slept: number[] = [];
  const rateLimits = new RateLimitPause(() => clock, async ms => { slept.push(ms); clock += ms; });
  const fresh = new FreshClient({ platform: 'freshservice', domain: `http://127.0.0.1:${port}`, apiKey: 'k' }, { connectionId: 'fresh-1', rateLimits });

  for (let i = 0; i < 3; i++) await fresh.getTicket(1);
  assert.deepEqual(slept, [600]); // 10 of 100 left: one request per 600 ms from the second paced request on

  const err: any = await fresh.getTicket(2).catch(e => e);
  assert.equal(err.response.status, 429);
  assert.equal(err.connectionId, 'fresh-1');
  assert.equal(classifySyncError(err).retryDelaySec, 30);
  assert.equal(rateLimits.remainingMs('fresh-1'), 0, "a 429's Retry-After is applied by the caller's pause, not by a hold");

  await fresh.getTicket(3);
  assert.equal(rateLimits.remainingMs('fresh-1'), 60_000, 'no budget left on a successful response: the site is held for one window');
});

test('JFSHD-124: a paced client keeps the hold when an older request is answered after a newer one that used up the budget', async t => {
  let answerSlow!: () => void;
  const slowMayAnswer = new Promise<void>(resolve => { answerSlow = resolve; });
  let slowArrived!: () => void;
  const slowSent = new Promise<void>(resolve => { slowArrived = resolve; });
  const server = http.createServer((req, res) => {
    const remaining = req.url?.startsWith('/api/v2/tickets/1') ? '50' : req.url?.startsWith('/api/v2/tickets/2') ? '0' : '40';
    const answer = () => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'X-Ratelimit-Total': '100', 'X-RateLimit-Remaining': remaining });
      res.end(JSON.stringify({ ticket: { id: 1 } }));
    };
    if (!req.url?.startsWith('/api/v2/tickets/1')) return answer();
    slowArrived();
    void slowMayAnswer.then(answer);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const { port } = server.address() as AddressInfo;
  let clock = 1_000_000;
  const rateLimits = new RateLimitPause(() => clock, async ms => { clock += ms; });
  const fresh = new FreshClient({ platform: 'freshservice', domain: `http://127.0.0.1:${port}`, apiKey: 'k' }, { connectionId: 'fresh-1', rateLimits });

  const slow = fresh.getTicket(1); // sent first, answered last with the budget of before
  await slowSent;
  clock += 10;
  await fresh.getTicket(2); // sent later, answered first: no budget left
  assert.equal(rateLimits.remainingMs('fresh-1'), 60_000);
  clock += 10;
  answerSlow();
  await slow;
  assert.equal(rateLimits.remainingMs('fresh-1'), 59_990, 'the late answer of the older request does not end the hold');
  clock += 10;
  await fresh.getTicket(3); // sent after the hold: a budget again means a new window
  assert.equal(rateLimits.remainingMs('fresh-1'), 0);
});

test('Freshdesk has no ticket tasks: the task methods fail with a fatal validation error before any request', async () => {
  const desk = createClient('freshdesk', 'support.freshdesk.com');
  let requests = 0;
  const count = async () => { requests++; return { data: {} }; };
  (desk as any).client = { get: count, post: count, put: count };
  const message = 'Freshdesk has no ticket tasks; turn off sub-task sync for this rule';
  const calls = [() => desk.createTask(1, { title: 't' }), () => desk.updateTask(1, 2, { status: 3 }), () => desk.getTasks(1)];
  for (const call of calls) {
    await assert.rejects(call, (err: any) => err.status === 400 && err.message === message);
  }
  assert.equal(requests, 0);
  const error = await calls[0]!().catch(e => e);
  const classified = classifySyncError(error);
  assert.equal(classified.isFatal, true);
  assert.equal(classified.category, 'VALIDATION');
});

test('assertFreshRuleOptionsSupported refuses sub-task sync and a department on Freshdesk only, a company and a product on Freshservice only', () => {
  assert.throws(() => assertFreshRuleOptionsSupported('freshdesk', { subtaskSync: { enabled: true } as any }),
    (err: any) => err.status === 400 && err.message === 'Freshdesk has no ticket tasks; turn off sub-task sync for this rule');
  assert.throws(() => assertFreshRuleOptionsSupported('freshdesk', { freshDepartmentId: 5 }),
    (err: any) => err.status === 400 && err.message === 'Freshdesk has no departments; clear the Freshworks department of this rule');
  assertFreshRuleOptionsSupported('freshdesk', { subtaskSync: { enabled: false } as any });
  assertFreshRuleOptionsSupported('freshdesk', {});
  assertFreshRuleOptionsSupported('freshservice', { subtaskSync: { enabled: true } as any, freshDepartmentId: 5 });
  for (const options of [{ freshCompanyId: 5 }, { freshProductId: 5 }]) {
    assert.throws(() => assertFreshRuleOptionsSupported('freshservice', options),
      (err: any) => err.status === 400 && err.message === 'Freshservice tickets have no company or product; clear the Freshdesk company and product of this rule');
    assertFreshRuleOptionsSupported('freshdesk', options);
  }
  assertFreshRuleOptionsSupported('freshservice', { freshCompanyId: null, freshProductId: null });
});

test('getTimedDateFields names only the Freshservice date fields whose value holds a time (JFSHD-206)', async () => {
  const fresh = new FreshClient({ platform: 'freshservice', domain: 'test.freshservice.com', apiKey: 'k', dateTimezone: 'Europe/Kyiv' });
  assert.equal(fresh.dateTimezone, 'Europe/Kyiv');
  let reads = 0;
  (fresh as any).client = { get: async () => { reads++; return { data: { ticket_fields: [
    { name: 'due', field_type: 'custom_date', date_only: false }, { name: 'day', field_type: 'custom_date', date_only: true },
    { name: 'cf_date', type: 'custom_date' }, { name: 'note', field_type: 'custom_text', date_only: false }
  ] } }; } };
  assert.deepEqual([...await fresh.getTimedDateFields()], ['due']);
  assert.equal((await fresh.getTicketFieldTypes()).get('day'), 'custom_date');
  assert.equal(reads, 1, 'both read one cached catalogue');
});

// --- Freshservice workspaces (JFSHD-190) ---

/** A client whose requests are recorded; `answer` builds the response of each. */
function recordingClient(platform: 'freshservice' | 'freshdesk', answer: (url: string, params: any) => any = () => ({ data: platform === 'freshdesk' ? [] : { tickets: [] } })) {
  const client = new FreshClient({ platform, domain: platform === 'freshdesk' ? 'test.freshdesk.com' : 'test.freshservice.com', apiKey: 'k', serviceAgentId: 9 });
  const requests: Array<{ url: string; params: any }> = [];
  (client as any).client = {
    get: async (url: string, cfg: any = {}) => { requests.push({ url, params: cfg.params }); return answer(url, cfg.params); },
    post: async (url: string, body: any) => { requests.push({ url, params: body }); return { data: { id: 1 } }; }
  };
  return { client, requests };
}

test('getUpdatedTickets sends workspace_id to Freshservice when given, nothing without it, and never to Freshdesk', async () => {
  const since = '2026-01-01T00:00:00Z';
  const service = recordingClient('freshservice');
  await service.client.getUpdatedTickets(since, 2, { workspaceId: 3 });
  await service.client.getUpdatedTickets(since, 2);
  await service.client.getUpdatedTickets(since, 2, { workspaceId: undefined });
  const polling = { updated_since: since, page: 2, per_page: 30, order_type: 'asc' };
  assert.deepEqual(service.requests.map(request => request.params), [{ ...polling, workspace_id: 3 }, polling, polling]);

  const desk = recordingClient('freshdesk');
  await desk.client.getUpdatedTickets(since, 2, { workspaceId: 3, orderBy: 'created_at' });
  assert.deepEqual(desk.requests.map(request => request.params), [{ ...polling, order_by: 'created_at' }]);
});

test('filterTickets sends the workspace as a URL parameter on the default listing, and inside the query for a custom one', async () => {
  const service = recordingClient('freshservice', () => ({ data: { tickets: [{ id: 1 }], total: 1 } }));
  await service.client.filterTickets('', 2, 3);
  assert.deepEqual(service.requests[0], { url: '/api/v2/tickets', params: { page: 2, per_page: 100, updated_since: '1970-01-01T00:00:00Z', workspace_id: 3 } });

  // The filter endpoint refuses a workspace_id URL parameter, so a query with OR is grouped and the workspace joins it.
  await service.client.filterTickets('status:2 OR status:3', 1, 3);
  assert.deepEqual(service.requests[1], { url: '/api/v2/tickets/filter', params: { query: '"(status:2 OR status:3) AND workspace_id:3"', page: 1 } });
  assert.equal('workspace_id' in service.requests[1]!.params, false);
  // A query that is already quoted is not quoted twice.
  await service.client.filterTickets('"status:2"', 1, 3);
  assert.equal(service.requests[2]!.params.query, '"(status:2) AND workspace_id:3"');

  // Without a workspace the request is what it was before: the query string is byte-identical.
  await service.client.filterTickets('status:2 OR status:3');
  await service.client.filterTickets('"status:2"');
  assert.deepEqual(service.requests.slice(3).map(request => request.params), [{ query: '"status:2 OR status:3"', page: 1 }, { query: '"status:2"', page: 1 }]);
  await service.client.filterTickets('', 1);
  assert.equal('workspace_id' in service.requests[5]!.params, false);
});

test('workspace 0 ("all workspaces") is never sent: an account with one workspace answers it with an empty list', async () => {
  const { client, requests } = recordingClient('freshservice', url => ({ data: url === '/api/v2/tickets/filter' ? { tickets: [], total: 0 } : { tickets: [], groups: [], ticket_fields: [], ticket: { id: 1 } } }));
  await client.getUpdatedTickets('2026-01-01T00:00:00Z', 1, { workspaceId: 0 });
  await client.filterTickets('', 1, 0);
  await client.filterTickets('status:2', 1, 0);
  await client.getGroups(0);
  await client.getTicketFields(0);
  await client.createTicket({ subject: 's', description: 'd', workspaceId: 0 });
  assert.equal(requests.length, 6);
  assert.ok(requests.every(request => !JSON.stringify(request.params).includes('workspace_id')));
});

test('filterTickets never sends a workspace to Freshdesk', async () => {
  const desk = recordingClient('freshdesk', url => ({ data: url === '/api/v2/search/tickets' ? { results: [{ id: 1 }], total: 1 } : [{ id: 1 }] }));
  await desk.client.filterTickets('', 1, 3);
  await desk.client.filterTickets('status:2 OR status:3', 1, 3);
  await desk.client.filterTickets('company_id:5', 1, 3);
  assert.deepEqual(desk.requests, [
    { url: '/api/v2/tickets', params: { page: 1, per_page: 100, updated_since: '1970-01-01T00:00:00Z' } },
    { url: '/api/v2/search/tickets', params: { query: '"status:2 OR status:3"', page: 1 } },
    { url: '/api/v2/tickets', params: { company_id: '5', page: 1, per_page: 100, updated_since: '1970-01-01T00:00:00Z' } }
  ]);
});

test('the fallback ticket field catalogue gets the workspace too, and Freshdesk gets none on either endpoint', async () => {
  const missing = (primary: string) => (url: string) => {
    if (url === primary) throw { response: { status: 404 } };
    return { data: { ticket_fields: [{ name: 'fallback', field_type: 'custom_text' }] } };
  };
  const service = recordingClient('freshservice', missing('/api/v2/ticket_form_fields'));
  assert.deepEqual((await service.client.getTicketFields(3)).map(field => field.name), ['fallback']);
  assert.deepEqual(service.requests, [
    { url: '/api/v2/ticket_form_fields', params: { workspace_id: 3 } },
    { url: '/api/v2/ticket_fields', params: { workspace_id: 3 } }
  ]);

  const desk = recordingClient('freshdesk', missing('/api/v2/ticket_fields'));
  await desk.client.getTicketFields(3);
  assert.deepEqual(desk.requests, [{ url: '/api/v2/ticket_fields', params: {} }, { url: '/api/v2/ticket_form_fields', params: {} }]);
});

test('ticket fields and groups of a workspace are requested with workspace_id and cached apart from the primary workspace', async () => {
  const service = recordingClient('freshservice', (url, params) => url === '/api/v2/groups'
    ? { data: { groups: [{ id: params.workspace_id ?? 1 }] } }
    : { data: { ticket_fields: [{ name: params.workspace_id ? 'hr_only' : 'primary_only', field_type: 'custom_text' }] } });
  assert.deepEqual((await service.client.getTicketFields(3)).map(field => field.name), ['hr_only']);
  assert.deepEqual(service.requests[0], { url: '/api/v2/ticket_form_fields', params: { workspace_id: 3 } });
  assert.deepEqual((await service.client.getTicketFields()).map(field => field.name), ['primary_only']);
  assert.deepEqual(service.requests[1], { url: '/api/v2/ticket_form_fields', params: {} });

  // Field types: one catalogue per workspace, each read once.
  assert.deepEqual([...await service.client.getTicketFieldTypes(3)], [['hr_only', 'custom_text']]);
  assert.deepEqual([...await service.client.getTicketFieldTypes()], [['primary_only', 'custom_text']]);
  assert.deepEqual([...await service.client.getTicketFieldTypes(3)], [['hr_only', 'custom_text']]);
  assert.deepEqual([...await service.client.getTimedDateFields(3)], []);
  assert.equal(service.requests.length, 4, 'two catalogue reads for the field types, none repeated');

  // Groups: the parameter goes with the page parameters, and two workspaces never share a list.
  assert.deepEqual((await service.client.getGroups(3)).items, [{ id: 3 }]);
  assert.deepEqual((await service.client.getGroups(4)).items, [{ id: 4 }]);
  assert.deepEqual((await service.client.getGroups()).items, [{ id: 1 }]);
  assert.deepEqual((await service.client.getGroups(3)).items, [{ id: 3 }]);
  assert.deepEqual(service.requests.slice(4).map(request => request.params), [
    { page: 1, per_page: 100, workspace_id: 3 }, { page: 1, per_page: 100, workspace_id: 4 }, { page: 1, per_page: 100 }
  ]);
});

test('Freshdesk never gets workspace_id on its fields and groups', async () => {
  const desk = recordingClient('freshdesk', url => ({ data: url === '/api/v2/groups' ? { groups: [] } : [] }));
  await desk.client.getTicketFields(3);
  await desk.client.getGroups(3);
  assert.deepEqual(desk.requests.map(request => request.params), [{}, { page: 1, per_page: 100 }]);
});

test('getWorkspaces reads page by page on Freshservice, is empty on Freshdesk without a request and on 403', async () => {
  const service = recordingClient('freshservice', (_url, params) => ({
    data: { workspaces: Array.from({ length: params.page === 1 ? 100 : 2 }, (_, i) => ({ id: params.page * 1000 + i, primary: params.page === 1 && i === 0 })) }
  }));
  const list = await service.client.getWorkspaces();
  assert.equal(list.items.length, 102);
  assert.equal(list.truncated, false);
  assert.deepEqual(service.requests, [
    { url: '/api/v2/workspaces', params: { page: 1, per_page: 100 } }, { url: '/api/v2/workspaces', params: { page: 2, per_page: 100 } }
  ]);

  const desk = recordingClient('freshdesk', url => assert.fail(`Unexpected request to ${url}`));
  assert.deepEqual(await desk.client.getWorkspaces(), { items: [], truncated: false });
  assert.equal(desk.requests.length, 0);

  const forbidden = new FreshClient({ platform: 'freshservice', domain: 'test.freshservice.com', apiKey: 'k' });
  (forbidden as any).client = { get: async () => { throw { response: { status: 403 } }; } };
  assert.deepEqual(await forbidden.getWorkspaces(), { items: [], truncated: false });
});

test('createTicket sends the workspace of the rule on Freshservice, a standard-field mapping wins, and Freshdesk never gets it', async () => {
  const service = recordingClient('freshservice');
  await service.client.createTicket({ subject: 's', description: 'd', workspaceId: 3 });
  await service.client.createTicket({ subject: 's', description: 'd', workspaceId: 3, standardFields: { workspace_id: 'HR (ID: 5)' } });
  await service.client.createTicket({ subject: 's', description: 'd' });
  assert.deepEqual(service.requests.map(request => request.params.workspace_id), [3, 5, undefined]);
  assert.equal('workspace_id' in service.requests[2]!.params, false);

  const desk = recordingClient('freshdesk');
  await desk.client.createTicket({ subject: 's', description: 'd', workspaceId: 3 });
  assert.equal('workspace_id' in desk.requests[0]!.params, false);
});

test('assertFreshRuleOptionsSupported refuses a workspace on Freshdesk only', () => {
  assert.throws(() => assertFreshRuleOptionsSupported('freshdesk', { freshWorkspaceId: 3 }),
    (err: any) => err.status === 400 && err.message === 'Freshdesk has no workspaces; clear the Freshservice workspace of this rule');
  assertFreshRuleOptionsSupported('freshservice', { freshWorkspaceId: 3 });
  assertFreshRuleOptionsSupported('freshdesk', { freshWorkspaceId: null });
  assertFreshRuleOptionsSupported('freshdesk', {});
});
