import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FreshClient } from '../services/freshservice/freshClient.js';
import { JiraClient } from '../services/jira/jiraClient.js';
import { MigrationCancelledError, MigrationEngine, MigrationError } from '../services/migration/migrationEngine.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';

const http = (status: number) => ({ response: { status, headers: {} }, message: `HTTP ${status}` });

function fixture(opts: {
  integration?: any;
  clients?: any;
  issues?: any[];
  tickets?: any[];
  total?: number;
  hasRunningMigration?: boolean | ((integrationId: string) => boolean);
  handleJiraEvent?: (event: any) => Promise<void | boolean>;
  handleFreshEvent?: (event: any) => Promise<void | boolean>;
  searchIssues?: (jql: string, start: number, size: number, fields: string[], nextPageToken?: string) => Promise<any>;
  filterTickets?: (filter: string, page: number, workspaceId?: number) => Promise<any>;
  onSleep?: (ms: number) => void;
  linked?: Array<string | number>;
} = {}) {
  let task: any;
  const jqls: string[] = [];
  const requestedFields: string[][] = [];
  const delays: number[] = [];
  const clock = { now: 1_000_000 }; // fake time: the fake sleep advances it
  const pause = new RateLimitPause(() => clock.now);
  const logs: any[] = [];
  const parked: Array<{ ids: string[]; at: Date }> = [];
  const db = {
    addLog: (entry: any) => { logs.push(entry); },
    parkQueueJobsForConnections: (ids: string[], at: Date) => { parked.push({ ids, at }); return 0; },
    getIntegration: () => opts.integration === undefined
      ? { id: 'selected', name: 'rule', jiraProjectKey: 'TEST', jiraIssueType: 'Task' }
      : opts.integration,
    getSyncLinkByJiraKey: (_connectionId: string, key: string) => (opts.linked?.includes(key) ? { id: 'link' } : null),
    getSyncLinkByFreshId: (_connectionId: string, id: number) => (opts.linked?.includes(id) ? { id: 'link' } : null),
    createMigrationTask: (value: any) => { task = { ...value }; },
    updateMigrationProgress: (_id: string, update: any) => { Object.assign(task, update); },
    markMigrationCancelling: () => { if (task.status !== 'RUNNING') return false; task.status = 'CANCELLING'; return true; },
    hasRunningMigration: (integrationId: string) => typeof opts.hasRunningMigration === 'function'
      ? opts.hasRunningMigration(integrationId)
      : Boolean(opts.hasRunningMigration)
  };
  const issues = opts.issues || [];
  const tickets = opts.tickets || [];
  const engine = {
    getClients: () => opts.clients === undefined ? ({
      jiraConnectionId: 'jira-conn', freshConnectionId: 'fresh-conn',
      jiraClient: { searchIssues: async (jql: string, start: number, size: number, fields: string[], nextPageToken?: string) => {
        jqls.push(jql);
        requestedFields.push(fields);
        if (opts.searchIssues) return opts.searchIssues(jql, start, size, fields, nextPageToken);
        return { total: issues.length, issues: start === 0 ? issues : [], isLast: true };
      } },
      freshClient: { filterTickets: async (filter: string, page: number, workspaceId?: number) => {
        if (opts.filterTickets) return opts.filterTickets(filter, page, workspaceId);
        return { total: opts.total, tickets: page === 1 ? tickets : [] };
      } }
    }) : opts.clients,
    handleJiraEvent: opts.handleJiraEvent || (async () => true),
    handleFreshEvent: opts.handleFreshEvent || (async () => true)
  };
  const migration = new MigrationEngine(db as any, engine as any, pause);
  (migration as any).sleep = async (ms: number) => {
    delays.push(ms);
    clock.now += ms;
    opts.onSleep?.(ms);
  };
  const run = async (direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA', query?: string) => {
    await migration.startMigration({ integrationId: 'selected', direction, query });
    await Promise.all((migration as any).activeTasks.values());
    return task;
  };
  return { run, jqls, requestedFields, delays, pause, logs, parked, migration, getTask: () => task };
}

test('default JQL quotes project and issue type safely', async () => {
  const f = fixture({ integration: { id: 'selected', name: 'rule', jiraProjectKey: 'TEST', jiraIssueType: 'Sub "task"' } });
  await f.run('JIRA_TO_FRESH');
  const expected = 'project = "TEST" AND issuetype = "Sub \\"task\\""';
  assert.ok(f.jqls.length >= 2);
  assert.ok(f.jqls.every(jql => jql.startsWith(expected)));
  assert.ok(f.jqls.some(jql => jql.endsWith('ORDER BY created ASC')));
});

test('item hitting a 429 once is retried and counted as success with one wait', async () => {
  let calls = 0;
  const f = fixture({
    issues: [{ key: 'T-1' }],
    handleJiraEvent: async event => {
      if (++calls === 1) {
        event.onDiagnostic({ status: 'FAILED', reason: 'stale' });
        throw { response: { status: 429, headers: {} } };
      }
      return true;
    }
  });
  const task = await f.run('JIRA_TO_FRESH');
  assert.equal(calls, 2);
  assert.equal(task.status, 'COMPLETED');
  assert.equal(task.successItems, 1);
  assert.equal(task.failedItems, 0);
  assert.equal(f.delays.length, 60); // waited out the 60 s pause in 1 s slices
  assert.ok(f.delays.every(ms => ms === 1000));
  assert.equal(task.diagnostics.at(-1).status, 'SYNCED');
});

test('item failing every attempt with 503 is retried twice and counted failed once; 400 is not retried', async () => {
  let transientCalls = 0;
  let fatalCalls = 0;
  const f = fixture({
    issues: [{ key: 'T-1' }, { key: 'T-2' }],
    handleJiraEvent: async event => {
      if (event.issue.key === 'T-1') { transientCalls++; throw http(503); }
      fatalCalls++;
      throw http(400);
    }
  });
  const task = await f.run('JIRA_TO_FRESH');
  assert.equal(transientCalls, 3);
  assert.equal(fatalCalls, 1);
  assert.equal(task.failedItems, 2);
  assert.equal(task.successItems, 0);
  assert.equal(f.delays.reduce((a, b) => a + b, 0), 60_000);
  assert.ok(f.delays.every(ms => ms <= 1000));
});

test('lock contention is retried after five seconds in <=1s slices', async () => {
  let calls = 0;
  const f = fixture({
    tickets: [{ id: 7 }],
    handleFreshEvent: async () => {
      if (++calls === 1) throw new Error('Sync already in progress for link:x');
      return true;
    }
  });
  const task = await f.run('FRESH_TO_JIRA');
  assert.equal(calls, 2);
  assert.equal(task.successItems, 1);
  assert.deepEqual(f.delays, [1000, 1000, 1000, 1000, 1000]);
});

test('page fetch failing once with 503 does not abort the run', async () => {
  let calls = 0;
  const f = fixture({
    searchIssues: async () => {
      if (++calls === 2) throw http(503); // call 1 is the start-up dry-run count
      return { total: 1, issues: [{ key: 'T-1' }], isLast: true };
    }
  });
  const task = await f.run('JIRA_TO_FRESH');
  assert.equal(task.status, 'COMPLETED');
  assert.equal(task.successItems, 1);
  assert.equal(f.delays.reduce((a, b) => a + b, 0), 30_000);
  assert.ok(f.delays.every(ms => ms <= 1000));
});

test('scope-filtered tickets do not trigger an incomplete result set error', async () => {
  const f = fixture({
    integration: { id: 'selected', name: 'rule', freshDepartmentId: 1 },
    tickets: [{ id: 1, department_id: 1 }, { id: 2, department_id: 2 }, { id: 3, department_id: 2 }],
    total: 3
  });
  const task = await f.run('FRESH_TO_JIRA');
  assert.equal(task.status, 'COMPLETED');
  assert.equal(task.processedItems, 1);
  assert.ok(!(task.errors || []).some((e: string) => /incomplete/.test(e)));
});

test('the default migration of a Freshdesk rule reads only its company, checked locally too; a typed query replaces it', async () => {
  const filters: string[] = [];
  const f = fixture({
    integration: { id: 'selected', name: 'rule', freshCompanyId: 5, freshProductId: 6 },
    filterTickets: async (filter, page) => {
      filters.push(filter);
      return { tickets: page === 1 ? [{ id: 1, company_id: 5 }, { id: 2, company_id: null }, { id: 3, company_id: 6 }] : [], pageSize: 100 };
    }
  });
  const task = await f.run('FRESH_TO_JIRA');
  assert.equal(task.status, 'COMPLETED');
  assert.equal(task.processedItems, 1);
  assert.equal(task.totalItems, 1);
  assert.deepEqual([...new Set(filters)], ['company_id:5']);
  filters.length = 0;
  await f.run('FRESH_TO_JIRA', 'status:2');
  assert.deepEqual([...new Set(filters)], ['status:2']);
});

test('a dry run and a run list the workspace of the rule, for the default listing and for a typed query (JFSHD-190)', async () => {
  const seen: Array<[string, number | undefined]> = [];
  const f = fixture({
    integration: { id: 'selected', name: 'rule', freshWorkspaceId: 3 },
    filterTickets: async (filter, page, workspaceId) => { seen.push([filter, workspaceId]); return { tickets: page === 1 ? [{ id: 1 }] : [], pageSize: 100 }; }
  });
  await (f.migration as any).dryRun({ integrationId: 'selected', direction: 'FRESH_TO_JIRA' });
  await (f.migration as any).dryRun({ integrationId: 'selected', direction: 'FRESH_TO_JIRA', query: 'status:2' });
  assert.deepEqual([...new Set(seen.map(entry => JSON.stringify(entry)))], ['["",3]', '["status:2",3]']);
  seen.length = 0;
  assert.equal((await f.run('FRESH_TO_JIRA')).status, 'COMPLETED');
  assert.equal((await f.run('FRESH_TO_JIRA', 'status:2')).status, 'COMPLETED');
  assert.deepEqual([...new Set(seen.map(entry => JSON.stringify(entry)))], ['["",3]', '["status:2",3]']);

  // A rule without a workspace passes none.
  seen.length = 0;
  const plain = fixture({ filterTickets: async (filter, _page, workspaceId) => { seen.push([filter, workspaceId]); return { tickets: [], pageSize: 100 }; } });
  await plain.run('FRESH_TO_JIRA');
  assert.ok(seen.length > 0 && seen.every(([, workspaceId]) => workspaceId === undefined));
});

test('the requests of a migration of a workspace carry it as a URL parameter, or inside a typed query', async () => {
  const requests: Array<{ url: string; params: any }> = [];
  const fresh = new FreshClient({ platform: 'freshservice', domain: 'example.freshservice.com', apiKey: 'k' });
  (fresh as any).client = { get: async (url: string, { params }: any) => { requests.push({ url, params }); return { data: { tickets: [], total: 0 } }; } };
  const f = fixture({ integration: { id: 'selected', name: 'rule', freshWorkspaceId: 3 }, filterTickets: (filter, page, workspaceId) => fresh.filterTickets(filter, page, workspaceId) });
  await (f.migration as any).dryRun({ integrationId: 'selected', direction: 'FRESH_TO_JIRA' });
  await (f.migration as any).dryRun({ integrationId: 'selected', direction: 'FRESH_TO_JIRA', query: 'status:2 OR status:3' });
  assert.deepEqual(requests.map(request => [request.url, request.params.workspace_id, request.params.query]), [
    ['/api/v2/tickets', 3, undefined],
    ['/api/v2/tickets/filter', undefined, '"(status:2 OR status:3) AND workspace_id:3"']
  ]);
});

test('the default migration of a Freshservice rule with a department reads it through the filter endpoint, page by page (JFSHD-196)', async () => {
  const requests: Array<{ url: string; params: any }> = [];
  const fresh = new FreshClient({ platform: 'freshservice', domain: 'example.freshservice.com', apiKey: 'k' });
  // As the live account answers: the listing refuses department_id, the filter endpoint pages by 30 with a total.
  (fresh as any).client = { get: async (url: string, { params }: any) => {
    requests.push({ url, params });
    if (url !== '/api/v2/tickets/filter') throw http(400);
    const length = params.page === 1 ? 30 : params.page === 2 ? 5 : 0;
    return { data: { total: 35, tickets: Array.from({ length }, (_, i) => ({ id: (params.page - 1) * 30 + i + 1, department_id: 5 })) } };
  } };
  const handled: number[] = [];
  const f = fixture({
    integration: { id: 'selected', name: 'rule', freshDepartmentId: 5 },
    filterTickets: (filter, page, workspaceId) => fresh.filterTickets(filter, page, workspaceId),
    handleFreshEvent: async event => { handled.push(event.ticket.id); }
  });
  const dry = await f.migration.dryRun({ integrationId: 'selected', direction: 'FRESH_TO_JIRA' });
  assert.equal(dry.total, 35);
  assert.equal(dry.preview.length, 10);
  const task = await f.run('FRESH_TO_JIRA');
  assert.equal(task.status, 'COMPLETED');
  assert.equal(task.totalItems, 35);
  assert.deepEqual(handled, Array.from({ length: 35 }, (_, i) => i + 1));
  assert.deepEqual([...new Set(requests.map(request => request.params.query))], ['"department_id:5"']);
});

test('a department query on a Freshdesk connection is refused with 400 before a request or a task, typed or from an old rule (JFSHD-196)', async () => {
  let requests = 0;
  const desk = new FreshClient({ platform: 'freshdesk', domain: 'example.freshdesk.com', apiKey: 'k' });
  (desk as any).client = { get: async () => { requests++; return { data: [] }; } };
  for (const [integration, query] of [
    [{ id: 'selected', name: 'rule' }, 'department_id:5'], [{ id: 'selected', name: 'rule', freshDepartmentId: 5 }, undefined]
  ] as const) {
    const f = fixture({ integration, filterTickets: (filter, page, workspaceId) => desk.filterTickets(filter, page, workspaceId) });
    const refused = (err: any) => err instanceof MigrationError && err.statusCode === 400 && /Freshdesk has no departments/.test(err.message);
    await assert.rejects(f.migration.dryRun({ integrationId: 'selected', direction: 'FRESH_TO_JIRA', query }), refused);
    await assert.rejects(f.migration.startMigration({ integrationId: 'selected', direction: 'FRESH_TO_JIRA', query }), refused);
    assert.equal(f.getTask(), undefined);
  }
  assert.equal(requests, 0);
});

test('a company listing without company_id fails the migration instead of migrating every ticket', async () => {
  const f = fixture({ integration: { id: 'selected', name: 'rule', freshCompanyId: 5 }, filterTickets: async () => ({ tickets: [{ id: 1 }], pageSize: 100 }) });
  const task = await f.run('FRESH_TO_JIRA');
  assert.equal(task.status, 'FAILED');
  assert.equal(task.processedItems, 0);
});

test('persisted errors and diagnostics stay bounded to the most recent entries', async () => {
  const issues = Array.from({ length: 130 }, (_, i) => ({ key: `T-${i + 1}` }));
  const f = fixture({
    issues,
    handleJiraEvent: async event => { if (Number(event.issue.key.slice(2)) > 20) throw http(400); return true; }
  });
  const task = await f.run('JIRA_TO_FRESH');
  assert.equal(task.processedItems, 130);
  assert.equal(task.diagnostics.length, 100);
  assert.equal(task.diagnostics[0].itemKey, 'T-31');
  assert.equal(task.diagnostics.at(-1).itemKey, 'T-130');
  assert.equal(task.errors.length, 50);
  assert.ok(task.errors[0].startsWith('T-81:'));
});

test('repeated 429s never consume a transient attempt or fail the item', async () => {
  let calls = 0;
  const f = fixture({
    issues: [{ key: 'T-1' }],
    handleJiraEvent: async () => {
      if (++calls <= 5) throw { response: { status: 429, headers: { 'retry-after': '2' } } };
      return true;
    }
  });
  const task = await f.run('JIRA_TO_FRESH');
  assert.equal(calls, 6);
  assert.equal(task.successItems, 1);
  assert.equal(task.failedItems, 0);
});

for (const [label, tag, expected] of [
  ['an untagged item 429 pauses both connections of the item', undefined, ['jira-conn', 'fresh-conn']],
  ['a tagged item 429 pauses only the connection it came from', 'fresh-conn', ['fresh-conn']]
] as const) {
  test(label, async () => {
    let calls = 0;
    const paused: Array<[string, number]> = [];
    const f = fixture({
      issues: [{ key: 'T-1' }],
      handleJiraEvent: async () => {
        if (++calls === 1) throw { response: { status: 429, headers: { 'retry-after': '120' } }, ...(tag ? { connectionId: tag } : {}) };
        return true;
      }
    });
    const real = f.pause.pause.bind(f.pause);
    f.pause.pause = (id: string, sec: number) => { paused.push([id, sec]); return real(id, sec); };
    await f.run('JIRA_TO_FRESH');
    assert.deepEqual(paused, expected.map(id => [id, 120]));
    assert.deepEqual(f.parked.map(p => p.ids), expected.map(id => [id])); // the queue jobs of each paused site are parked
    assert.equal(f.delays.length, 120);
  });
}

test('a pause set by the queue makes migration wait before its next call on that connection only', async () => {
  const f = fixture({
    issues: [{ key: 'T-1' }],
    handleJiraEvent: async () => true
  });
  f.pause.pause('fresh-conn', 5);
  const task = await f.run('JIRA_TO_FRESH');
  assert.equal(task.successItems, 1);
  assert.deepEqual(f.delays.slice(0, 5), [1000, 1000, 1000, 1000, 1000]); // the item sync calls Freshworks
  assert.equal(f.pause.remainingMs('fresh-conn'), 0);

  const other = fixture({ issues: [{ key: 'T-1' }], handleJiraEvent: async () => true });
  other.pause.pause('unrelated-conn', 5);
  assert.equal((await other.run('JIRA_TO_FRESH')).successItems, 1);
  assert.ok(!other.delays.includes(1000), 'a pause of an unrelated connection is not waited out');
});

test('cancelling during a pause ends the migration cleanly without counting failure or writing FAILED logs', async () => {
  let calls = 0;
  let migrationId = '';
  const f = fixture({
    issues: [{ key: 'T-1' }],
    handleJiraEvent: async event => {
      calls++;
      event.onDiagnostic({ status: 'FAILED', reason: 'stale' });
      throw { response: { status: 429, headers: { 'retry-after': '900' } } };
    },
    onSleep: () => { if (f.delays.length === 3) f.migration.cancelMigration(migrationId); }
  });
  await f.migration.startMigration({ integrationId: 'selected', direction: 'JIRA_TO_FRESH' }).then(t => { migrationId = t.id; });
  await Promise.all((f.migration as any).activeTasks.values());
  const task = f.getTask();
  assert.equal(task.status, 'CANCELLED');
  assert.equal(calls, 1);
  assert.ok(f.delays.length <= 4);
  assert.equal(task.failedItems, 0);
  assert.equal(task.processedItems, 0);
  assert.deepEqual(task.errors, []);
  assert.deepEqual(task.diagnostics, []);
  assert.ok(!f.logs.some(l => l.status === 'FAILED'));
});

test('cancelling during a transient 503 retry ends promptly and preserves prior item errors', async () => {
  let migrationId = '';
  const f = fixture({
    issues: [{ key: 'T-1' }, { key: 'T-2' }],
    handleJiraEvent: async event => {
      if (event.issue.key === 'T-1') throw http(400);
      throw http(503);
    },
    onSleep: () => { if (f.delays.length === 2) f.migration.cancelMigration(migrationId); }
  });
  await f.migration.startMigration({ integrationId: 'selected', direction: 'JIRA_TO_FRESH' }).then(t => { migrationId = t.id; });
  await Promise.all((f.migration as any).activeTasks.values());
  const task = f.getTask();
  assert.equal(task.status, 'CANCELLED');
  assert.equal(f.delays.length, 2); // stopped after 2s instead of sleeping 30s * 2
  assert.equal(task.processedItems, 1);
  assert.equal(task.failedItems, 1);
  assert.equal(task.errors.length, 1);
  assert.match(task.errors[0], /^T-1: HTTP 400/);
  assert.equal(task.diagnostics.length, 1);
  assert.equal(task.diagnostics[0].itemKey, 'T-1');
  assert.ok(!f.logs.some(l => l.status === 'FAILED'));
});

test('cancelling during a page-fetch retry preserves CANCELLED cleanly without overwriting errors', async () => {
  let calls = 0;
  let migrationId = '';
  const f = fixture({
    searchIssues: async () => {
      calls++;
      if (calls === 1) throw new Error('count boom');
      throw http(503);
    },
    onSleep: () => { if (f.delays.length === 2) f.migration.cancelMigration(migrationId); }
  });
  await f.migration.startMigration({ integrationId: 'selected', direction: 'JIRA_TO_FRESH' }).then(t => { migrationId = t.id; });
  await Promise.all((f.migration as any).activeTasks.values());
  const task = f.getTask();
  assert.equal(task.status, 'CANCELLED');
  assert.deepEqual(task.errors, ['Item count unavailable: count boom']);
  assert.ok(!f.logs.some(l => l.status === 'FAILED'));
  assert.ok(new MigrationCancelledError() instanceof Error);
});

test('Freshworks dry run stops at 100 pages and flags the total as capped', async () => {
  const pages: number[] = [];
  const f = fixture({
    filterTickets: async (_filter, page) => {
      pages.push(page);
      return { tickets: Array.from({ length: 30 }, (_, i) => ({ id: page * 100 + i })) };
    }
  });
  const result = await (f.migration as any).dryRun({ integrationId: 'selected', direction: 'FRESH_TO_JIRA' });
  assert.equal(pages.length, 100);
  assert.equal(result.total, 3000);
  assert.equal(result.totalCapped, true);
  assert.equal(result.preview.length, 10);
});

test('a full page of the reported size is followed by the next one and a short page ends the scan, for pages of 100 and of 30', async () => {
  const batch = (size: number, offset = 0) => Array.from({ length: size }, (_, i) => ({ id: offset + i + 1 }));
  for (const [pageSize, sizes, expectedPages] of [[100, [100, 30], [1, 2]], [30, [30, 30, 5], [1, 2, 3]]] as const) {
    for (const mode of ['dry run', 'run']) {
      const pages: number[] = [];
      const f = fixture({
        filterTickets: async (_filter, page) => {
          pages.push(page);
          return { tickets: batch(sizes[page - 1] ?? 0, (page - 1) * 100), pageSize };
        }
      });
      if (mode === 'dry run') await (f.migration as any).dryRun({ integrationId: 'selected', direction: 'FRESH_TO_JIRA' });
      else await f.run('FRESH_TO_JIRA');
      assert.deepEqual([...new Set(pages)], expectedPages, `${pageSize} ${mode}`);
    }
  }
});

test('the unfiltered Freshservice listing of the real client is read to the end in pages of 100', async () => {
  for (const [count, expectedPages] of [[130, [1, 2]], [200, [1, 2, 3]]] as const) {
    for (const mode of ['dry run', 'run']) {
      const pages: number[] = [];
      const fresh = new FreshClient({ platform: 'freshservice', domain: 'example.freshservice.com', apiKey: 'k' });
      (fresh as any).client = { get: async (_url: string, { params }: any) => {
        pages.push(params.page);
        const start = (params.page - 1) * params.per_page;
        const length = Math.max(0, Math.min(params.per_page, count - start));
        return { data: { tickets: Array.from({ length }, (_, i) => ({ id: start + i + 1 })) } };
      } };
      const handled: number[] = [];
      const f = fixture({
        filterTickets: (filter, page) => fresh.filterTickets(filter, page),
        handleFreshEvent: async event => { handled.push(event.ticket.id); }
      });
      if (mode === 'dry run') {
        const result = await (f.migration as any).dryRun({ integrationId: 'selected', direction: 'FRESH_TO_JIRA' });
        assert.equal(result.total, count);
      } else {
        assert.equal((await f.run('FRESH_TO_JIRA')).status, 'COMPLETED');
        assert.deepEqual(handled, Array.from({ length: count }, (_, i) => i + 1));
      }
      // A run counts the tickets with a dry run first.
      assert.deepEqual(pages, mode === 'dry run' ? expectedPages : [...expectedPages, ...expectedPages], `${count} ${mode}`);
    }
  }
});

test('dry run flags records that already have a link, in both directions', async () => {
  const jira = fixture({ issues: [{ key: 'T-1', fields: {} }, { key: 'T-2', fields: {} }], linked: ['T-2'] });
  const jiraResult = await (jira.migration as any).dryRun({ integrationId: 'selected', direction: 'JIRA_TO_FRESH' });
  assert.deepEqual(jiraResult.preview.map((p: any) => p.alreadySynced), [false, true]);

  const fresh = fixture({ tickets: [{ id: 1 }, { id: 2 }], total: 2, linked: [1] });
  const freshResult = await (fresh.migration as any).dryRun({ integrationId: 'selected', direction: 'FRESH_TO_JIRA' });
  assert.deepEqual(freshResult.preview.map((p: any) => p.alreadySynced), [true, false]);
});

test('Freshworks dry run with a definitive total is not flagged as capped', async () => {
  const f = fixture({ tickets: [{ id: 1 }], total: 1 });
  const result = await (f.migration as any).dryRun({ integrationId: 'selected', direction: 'FRESH_TO_JIRA' });
  assert.equal(result.total, 1);
  assert.equal(result.totalCapped, undefined);
});

test('a failed start-up count is recorded in errors and the log, and the migration still runs', async () => {
  let calls = 0;
  const f = fixture({
    searchIssues: async () => {
      if (++calls === 1) throw new Error('count boom');
      return { total: 1, issues: calls === 2 ? [{ key: 'T-1' }] : [], isLast: true };
    }
  });
  const task = await f.run('JIRA_TO_FRESH');
  assert.equal(task.status, 'COMPLETED');
  assert.equal(task.successItems, 1);
  assert.deepEqual(task.errors, ['Item count unavailable: count boom']);
  const started = f.logs.find(l => l.message.startsWith('Historical migration started'));
  assert.match(started.message, /item count unavailable/);
  assert.doesNotMatch(started.message, /~0 items/);
});

test('migration requests subtasks field only when subtaskSync is enabled and sleeps 500ms via this.sleep between Jira pages', async () => {
  let call = 0;
  const withSubtasks = fixture({
    integration: { id: 'selected', name: 'rule', jiraProjectKey: 'TEST', jiraIssueType: 'Task', subtaskSync: { enabled: true } },
    searchIssues: async (_jql, _start, _size, _fields, nextPageToken) => {
      call++;
      if (call === 1) return { total: 2, issues: [{ key: 'T-1' }], isLast: true }; // dry-run
      if (!nextPageToken) return { total: 2, issues: [{ key: 'T-1' }], nextPageToken: 'p2', isLast: false };
      return { total: 1, issues: [{ key: 'T-2' }], isLast: true };
    }
  });
  const task = await withSubtasks.run('JIRA_TO_FRESH');
  assert.equal(task.status, 'COMPLETED');
  assert.equal(task.processedItems, 2);
  assert.ok(withSubtasks.requestedFields[1].includes('subtasks'));
  assert.ok(withSubtasks.delays.includes(500));

  const withoutSubtasks = fixture({
    integration: { id: 'selected', name: 'rule', jiraProjectKey: 'TEST', jiraIssueType: 'Task', subtaskSync: { enabled: false } },
    issues: [{ key: 'T-1' }]
  });
  await withoutSubtasks.run('JIRA_TO_FRESH');
  assert.ok(!withoutSubtasks.requestedFields[1].includes('subtasks'));
});

test('Jira migration fails on repeated nextPageToken, empty non-final page, page cap, and incomplete totals, while allowing filter-skipped items', async () => {
  // 1. Repeated nextPageToken while !isLast
  let pageCall = 0;
  const repeatedToken = fixture({
    searchIssues: async () => {
      pageCall++;
      if (pageCall === 1) return { total: 4, issues: [{ key: 'T-1' }], isLast: true };
      return { total: 4, issues: [{ key: 'T-1' }], nextPageToken: 'stuck-token', isLast: false };
    }
  });
  const repeatedTask = await repeatedToken.run('JIRA_TO_FRESH');
  assert.equal(repeatedTask.status, 'FAILED');
  assert.match(repeatedTask.errors.at(-1), /cursor did not advance/i);

  // 2. Empty non-final page
  let emptyCall = 0;
  const emptyNonFinal = fixture({
    searchIssues: async () => {
      emptyCall++;
      if (emptyCall === 1) return { total: 5, issues: [{ key: 'T-1' }], isLast: true };
      return { total: 5, issues: [], isLast: false };
    }
  });
  const emptyTask = await emptyNonFinal.run('JIRA_TO_FRESH');
  assert.equal(emptyTask.status, 'FAILED');
  assert.match(emptyTask.errors[0], /empty non-final page/i);

  // 3. Page cap (10,000 pages)
  let capCall = 0;
  const capped = fixture({
    searchIssues: async () => {
      capCall++;
      if (capCall === 1) return { total: 0, issues: [], isLast: true };
      return { total: 0, issues: [{ key: `T-${capCall}` }], nextPageToken: `tok-${capCall}`, isLast: false };
    }
  });
  const cappedTask = await capped.run('JIRA_TO_FRESH');
  assert.equal(cappedTask.status, 'FAILED');
  assert.match(cappedTask.errors.at(-1), /page limit/i);

  // 4. Incomplete scan when processed < batch.total (offset search without isLast: true)
  let incompleteCall = 0;
  const incomplete = fixture({
    searchIssues: async (_jql, _start, _size, _fields, nextPageToken) => {
      incompleteCall++;
      if (incompleteCall === 1) return { total: 5, issues: [{ key: 'T-1' }], isLast: true };
      if (!nextPageToken) return { total: 5, issues: [{ key: 'T-1' }, { key: 'T-2' }], nextPageToken: 'p2', isLast: false };
      return { total: 0, issues: [] };
    }
  });
  const incompleteTask = await incomplete.run('JIRA_TO_FRESH');
  assert.equal(incompleteTask.status, 'FAILED');
  assert.match(incompleteTask.errors.at(-1), /incomplete result set \(2 of 5\)/i);

  // 5. Filter-skipped items count toward processedItems so processed === total passes cleanly
  const skipped = fixture({
    issues: [{ key: 'T-1' }, { key: 'T-2' }],
    handleJiraEvent: async event => event.issue.key === 'T-1'
  });
  const skippedTask = await skipped.run('JIRA_TO_FRESH');
  assert.equal(skippedTask.status, 'COMPLETED');
  assert.equal(skippedTask.processedItems, 2);
  assert.equal(skippedTask.successItems, 1);
  assert.equal(skippedTask.failedItems, 0);

  // 6. Jira Cloud cursor pagination trusts isLast: true even if approximate dryRun total was higher
  let cloudCall = 0;
  const cloudApproximate = fixture({
    searchIssues: async () => {
      cloudCall++;
      if (cloudCall === 1) return { total: 3, issues: [{ key: 'T-1' }], isLast: true };
      return { total: 2, issues: [{ key: 'T-1' }, { key: 'T-2' }], isLast: true };
    }
  });
  const cloudTask = await cloudApproximate.run('JIRA_TO_FRESH');
  assert.equal(cloudTask.status, 'COMPLETED');
  assert.equal(cloudTask.processedItems, 2);
  assert.equal(cloudTask.successItems, 2);
  assert.equal(cloudTask.failedItems, 0);
});

test('MigrationEngine sanitizes errors across tasks, diagnostics, sync_logs, and warnings without persisting stack traces', async t => {
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...args: any[]) => warnings.push(args.map(String).join(' ')));

  const secretBearer = 'Bearer super-secret-jwt-token';
  const secretBasic = 'Basic YWRtaW46cGFzc3dvcmQ=';
  let call = 0;
  const f = fixture({
    issues: [{ key: 'T-1' }, { key: 'T-2' }],
    searchIssues: async () => {
      call++;
      if (call === 1) {
        const countErr: any = new Error(`count failed with ${secretBearer}`);
        countErr.stack = 'Error: secret stack\n    at secretFile.ts:1:1';
        throw countErr;
      }
      return { total: 2, issues: [{ key: 'T-1' }, { key: 'T-2' }], isLast: true };
    },
    handleJiraEvent: async event => {
      if (event.issue.key === 'T-1') {
        const err: any = new Error('validation failed');
        err.response = { status: 400, data: { message: `Bad field token=${secretBearer}` } };
        err.stack = 'Error: secret item stack\n    at handler.ts:42:5';
        throw err;
      }
      const err2: any = new Error(`item failed with ${secretBasic}`);
      err2.stack = 'Error: secret item2 stack\n    at handler.ts:45:5';
      throw err2;
    }
  });
  const task = await f.run('JIRA_TO_FRESH');
  assert.equal(task.status, 'COMPLETED');
  const serialized = JSON.stringify({ task, warnings });
  assert.ok(!serialized.includes('super-secret-jwt-token'));
  assert.ok(!serialized.includes('YWRtaW46cGFzc3dvcmQ='));
  assert.ok(!serialized.includes('secretFile.ts'));
  assert.ok(!serialized.includes('secret item stack'));
  assert.ok(!serialized.includes('secret item2 stack'));
  assert.match(task.errors[0], /Bearer \[REDACTED\]/);
  assert.match(task.errors[1], /token=\[REDACTED\]/);
  assert.match(task.errors[2], /Basic \[REDACTED\]/);
  assert.match(task.diagnostics[0].reason, /token=\[REDACTED\]/);
  assert.match(task.diagnostics[1].reason, /Basic \[REDACTED\]/);

  // Top-level listing failure must not write raw err.stack to sync_logs.error
  const fatal = fixture({
    searchIssues: async () => {
      const err: any = new Error(`fatal failure ${secretBearer}`);
      err.stack = 'Error: TOP_LEVEL_STACK_LEAK\n    at search.ts:99:1';
      throw err;
    }
  });
  const fatalTask = await fatal.run('JIRA_TO_FRESH');
  assert.equal(fatalTask.status, 'FAILED');
  assert.ok(!JSON.stringify(fatalTask.errors).includes('super-secret-jwt-token'));
  const failedLog = fatal.logs.find(l => l.status === 'FAILED');
  assert.ok(failedLog);
  assert.ok(!String(failedLog.error).includes('TOP_LEVEL_STACK_LEAK'));
  assert.ok(!String(failedLog.error).includes('super-secret-jwt-token'));
  assert.match(failedLog.error, /Bearer \[REDACTED\]/);
});

test('MigrationEngine throws typed MigrationError codes for missing rules, missing connections, disabled rules, incompatible direction, conflicts, provider validation, and shutdown', async () => {
  await assert.rejects(
    fixture({ integration: null }).migration.dryRun({ integrationId: 'missing', direction: 'JIRA_TO_FRESH' }),
    (err: any) => err instanceof MigrationError && err.statusCode === 404
  );

  await assert.rejects(
    fixture({ clients: null }).migration.startMigration({ integrationId: 'selected', direction: 'JIRA_TO_FRESH' }),
    (err: any) => err instanceof MigrationError && err.statusCode === 400
  );

  await assert.rejects(
    fixture({ integration: { id: 'selected', name: 'r', enabled: true, direction: 'FRESH_TO_JIRA' } })
      .migration.dryRun({ integrationId: 'selected', direction: 'JIRA_TO_FRESH' }),
    (err: any) => err instanceof MigrationError && err.statusCode === 400
  );

  // Disabled rules allow dryRun but reject startMigration with 400
  const disabled = fixture({
    integration: { id: 'selected', name: 'r', enabled: false, jiraProjectKey: 'TEST', jiraIssueType: 'Task', direction: 'BIDIRECTIONAL' }
  });
  const dry = await disabled.migration.dryRun({ integrationId: 'selected', direction: 'JIRA_TO_FRESH' });
  assert.equal(dry.total, 0);
  await assert.rejects(
    disabled.migration.startMigration({ integrationId: 'selected', direction: 'JIRA_TO_FRESH' }),
    (err: any) => err instanceof MigrationError && err.statusCode === 400
  );

  // Freshdesk 300-ticket limit -> 400
  const fdLimit = fixture({
    filterTickets: async () => { throw new Error('Freshdesk filter exceeds the 300 ticket limit; narrow the migration query'); }
  });
  await assert.rejects(
    fdLimit.migration.dryRun({ integrationId: 'selected', direction: 'FRESH_TO_JIRA', query: 'status:2' }),
    (err: any) => err instanceof MigrationError && err.statusCode === 400
  );
  await assert.rejects(
    fdLimit.migration.startMigration({ integrationId: 'selected', direction: 'FRESH_TO_JIRA', query: 'status:2' }),
    (err: any) => err instanceof MigrationError && err.statusCode === 400
  );

  // Already running migration -> 409
  await assert.rejects(
    fixture({ hasRunningMigration: true }).migration.startMigration({ integrationId: 'selected', direction: 'JIRA_TO_FRESH' }),
    (err: any) => err instanceof MigrationError && err.statusCode === 409
  );

  // Concurrent startMigration for same integration -> 409
  let release!: () => void;
  const blocker = new Promise<void>(r => { release = r; });
  const concurrent = fixture({
    handleJiraEvent: async () => { await blocker; return true; },
    issues: [{ key: 'T-1' }]
  });
  const task = await concurrent.migration.startMigration({ integrationId: 'selected', direction: 'JIRA_TO_FRESH' });
  await assert.rejects(
    concurrent.migration.startMigration({ integrationId: 'selected', direction: 'JIRA_TO_FRESH' }),
    (err: any) => err instanceof MigrationError && err.statusCode === 409
  );
  release();
  await Promise.all((concurrent.migration as any).activeTasks.values());
  assert.equal(task.id, concurrent.getTask().id);

  // Stopping -> 503
  await concurrent.migration.stop();
  await assert.rejects(
    concurrent.migration.dryRun({ integrationId: 'selected', direction: 'JIRA_TO_FRESH' }),
    (err: any) => err instanceof MigrationError && err.statusCode === 503
  );
});

test('Jira migration fails with real JiraClient when Cloud search returns a non-empty isLast: false page without nextPageToken', async () => {
  const realJira = new JiraClient({ baseUrl: 'https://jira.invalid', email: 'bot@example.com', apiToken: 'tok' });
  let call = 0;
  (realJira as any).client = {
    post: async (url: string) => {
      if (url === '/rest/api/3/search/jql') {
        call++;
        return {
          data: {
            issues: [{ id: '1', key: 'T-1', fields: { summary: 'One' } }],
            isLast: false
          }
        };
      }
      if (url === '/rest/api/3/search/approximate-count') {
        return { data: { count: 2 } };
      }
      throw new Error(`Unexpected url ${url}`);
    }
  };

  const f = fixture({
    clients: { jiraClient: realJira, freshClient: {} }
  });
  const task = await f.run('JIRA_TO_FRESH');
  assert.equal(task.status, 'FAILED');
  assert.ok(call >= 2);
  assert.match(task.errors.at(-1), /non-final page is missing nextPageToken|incomplete result set/i);
});

test('Jira migration fails with real JiraClient on an empty Cloud page with a token and no isLast, not on one marked as the last (JFSHD-188)', async () => {
  let answer: Record<string, unknown> = { issues: [], nextPageToken: 'third' };
  const realJira = new JiraClient({ baseUrl: 'https://jira.example.invalid', email: 'bot@example.com', apiToken: 'tok' });
  const tokens: Array<string | undefined> = [];
  (realJira as any).client = {
    post: async (url: string, body: any) => {
      if (url === '/rest/api/3/search/approximate-count') return { data: { count: 2 } };
      assert.equal(url, '/rest/api/3/search/jql');
      tokens.push(body.nextPageToken);
      return { data: body.nextPageToken
        ? answer
        : { issues: [{ id: '1', key: 'T-1', fields: { summary: 'One' } }], nextPageToken: 'second' } };
    }
  };

  const f = fixture({
    clients: { jiraClient: realJira, freshClient: {} }
  });
  const task = await f.run('JIRA_TO_FRESH');
  assert.equal(task.status, 'FAILED');
  assert.deepEqual(tokens.slice(-2), [undefined, 'second'], 'the run stops at the empty second page');
  assert.match(task.errors.at(-1), /empty non-final page/);

  // A page that Jira marks as the last ends the run, as in polling, whatever token it carries.
  answer = { issues: [], nextPageToken: 'third', isLast: true };
  assert.equal((await f.run('JIRA_TO_FRESH')).status, 'COMPLETED');
});

test('Jira migration on the offset fallback reads every page of a server that returns fewer issues than asked, and fails when the total is never reached (JFSHD-153)', async () => {
  /** The legacy search of a server that returns one issue per page whatever maxResults asks for, and reports `total`. */
  const offsetJira = (keys: string[], total: number) => {
    const jira = new JiraClient({ baseUrl: 'https://jira.invalid', email: 'bot@example.com', apiToken: 'tok' });
    const offsets: number[] = [];
    (jira as any).client = { post: async (url: string, body: any) => {
      if (url !== '/rest/api/3/search') throw { response: { status: 404 } };
      if (body.maxResults === 0) return { data: { total } };
      offsets.push(body.startAt);
      return { data: { total, issues: keys.slice(body.startAt, body.startAt + 1).map(key => ({ id: key, key, fields: { summary: key } })) } };
    } };
    return { jira, offsets };
  };
  const run = async (keys: string[], total: number) => {
    const { jira, offsets } = offsetJira(keys, total);
    const synced: string[] = [];
    const f = fixture({ clients: { jiraClient: jira, freshClient: {} }, handleJiraEvent: async event => { synced.push(event.issue.key); return true; } });
    return { task: await f.run('JIRA_TO_FRESH'), synced, offsets };
  };

  const complete = await run(['T-1', 'T-2', 'T-3'], 3);
  assert.deepEqual([complete.task.status, complete.task.processedItems, complete.task.successItems, complete.task.failedItems], ['COMPLETED', 3, 3, 0]);
  assert.deepEqual(complete.synced, ['T-1', 'T-2', 'T-3']);
  // The estimate before the run reads offset 0 once; the run then advances by what each page returned.
  assert.deepEqual(complete.offsets.slice(-3), [0, 1, 2]);

  // The server counts an issue its listing never returns: the items read are kept, and the task does not report completion.
  const short = await run(['T-1', 'T-2', 'T-3'], 4);
  assert.deepEqual(short.synced, ['T-1', 'T-2', 'T-3']);
  assert.deepEqual([short.task.status, short.task.processedItems, short.task.successItems], ['FAILED', 3, 3]);
  assert.match(short.task.errors.at(-1), /empty non-final page/i);
});
