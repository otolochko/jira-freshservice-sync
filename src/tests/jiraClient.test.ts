import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import axios from 'axios';
import { JiraClient } from '../services/jira/jiraClient.js';
import { classifySyncError } from '../services/queue/errorClassifier.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';

function client() { return new JiraClient({ baseUrl: 'https://example.invalid', email: 'test', apiToken: 'test' }); }

test('an anonymous answer to rejected credentials is a 401, also as an empty search or a missing issue', async () => {
  const pause = new RateLimitPause();
  const jira = new JiraClient({ baseUrl: 'https://example.invalid', email: 'test', apiToken: 'expired' }, { connectionId: 'jira-1', rateLimits: pause });
  let headers: Record<string, string> = { 'X-Seraph-LoginReason': 'AUTHENTICATED_FAILED' };
  const adapter = (jira as any).client.defaults.adapter = async (config: any) => {
    const missing = config.url.includes('/issue/');
    const response = { data: missing ? '{"errorMessages":["Issue does not exist or you do not have permission to see it."]}' : '{"issues":[],"isLast":true}',
      status: missing ? 404 : 200, statusText: '', headers, config };
    if (missing) throw new axios.AxiosError('Request failed with status code 404', 'ERR_BAD_REQUEST', config, undefined, response);
    return response;
  };
  for (const call of [() => jira.searchIssues('project = P', 0, 100, ['updated'], undefined, false), () => jira.getIssue('P-1')]) {
    await assert.rejects(call(), (error: any) => {
      const { category, statusCode, sanitizedMessage } = classifySyncError(error);
      assert.deepEqual([category, statusCode, sanitizedMessage, error.connectionId],
        ['AUTH', 401, 'HTTP 401 Authentication/Permission Denied: Jira rejected the credentials of the connection', 'jira-1']);
      return true;
    });
  }
  // A site open to anonymous users can accept a write: it is made, so it is not refused afterwards.
  (jira as any).client.defaults.adapter = async (config: any) => ({ data: '{"id":"1","key":"P-1"}', status: 201, statusText: '', headers, config });
  assert.equal((await (jira as any).client.post('/rest/api/3/issue', {})).data.key, 'P-1');
  await assert.rejects((jira as any).client.get('/rest/api/3/myself'), (error: any) => error.response.status === 401);
  (jira as any).client.defaults.adapter = adapter;
  // Data Center sends the header with every answer.
  headers = { 'X-Seraph-LoginReason': 'OK' };
  assert.deepEqual((await jira.searchIssues('project = P', 0, 100, ['updated'], undefined, false)).issues, []);
  await assert.rejects(jira.getIssue('P-1'), (error: any) => classifySyncError(error).category === 'NOT_FOUND');
  pause.stop?.();
});

test('Cloud attachment media lookup uses a fixed tenant endpoint without following or reading signed URLs', async () => {
  const jira = client();
  const uuid = '12345678-1234-1234-1234-123456789abc';
  let calls = 0;
  let closed = 0;
  let location = `https://api.media.atlassian.com/file/${uuid}/binary?token=secret`;
  (jira as any).client = { get: async (url: string, options: any) => {
    calls++;
    assert.equal(url, '/rest/api/3/attachment/content/10136');
    assert.equal(options.maxRedirects, 0);
    assert.equal(options.responseType, 'stream');
    assert.deepEqual(options.params, { redirect: true });
    return { status: 303, headers: { location }, data: { destroy: () => { closed++; } } };
  } };
  assert.equal(await jira.getAttachmentMediaId('10136'), uuid);
  for (location of [
    `https://evil.invalid/file/${uuid}/binary`, `http://api.media.atlassian.com/file/${uuid}/binary`,
    `https://api.media.atlassian.com:444/file/${uuid}/binary`, `https://secret@api.media.atlassian.com/file/${uuid}/binary`,
    `https://api.media.atlassian.com/file/not-a-uuid/binary`, '/rest/api/3/attachment/content/10136'
  ]) assert.equal(await jira.getAttachmentMediaId('10136'), undefined);
  await assert.rejects(jira.getAttachmentMediaId('../10136'), /Invalid Jira attachment ID/);
  assert.equal(calls, 7);
  assert.equal(closed, calls);
});

test('attachment media lookup preserves provider retry classification without retaining signed headers', async () => {
  const jira = client();
  (jira as any).client = { get: async () => ({ status: 429, headers: { 'retry-after': '173', location: 'secret' }, data: { destroy() {} } }) };
  await assert.rejects(jira.getAttachmentMediaId('10136'), (error: any) => {
    assert.equal(classifySyncError(error).retryDelaySec, 173);
    assert.equal(error.response.headers.location, undefined);
    return true;
  });
});

test('issue creation and updates send HTML description formatting as ADF marks', async () => {
  const jira = client();
  const requests: any[] = [];
  (jira as any).client = {
    post: async (_url: string, body: any) => { requests.push(body); return { data: { id: '1', key: 'P-1' } }; },
    put: async (_url: string, body: any) => { requests.push(body); }
  };
  await jira.createIssue({ projectKey: 'P', issueType: 'Task', summary: 'test', description: '<p><strong>Formatted</strong></p>' });
  await jira.updateIssue('P-1', {}, '<p><strong>Formatted</strong></p>');
  for (const request of requests) {
    assert.deepEqual(request.fields.description.content[0].content, [{ type: 'text', text: 'Formatted', marks: [{ type: 'strong' }] }]);
  }
  await jira.updateIssue('P-1', {}, '');
  assert.deepEqual(requests[2].fields.description.content, []);
});

test('JQL matching uses Jira evaluation and surfaces invalid queries', async () => {
  const jira = client();
  const requests: any[] = [];
  (jira as any).client = {
    get: async () => ({ data: { id: '42' } }),
    post: async (url: string, body: any) => {
      requests.push({ url, body });
      return { data: { matches: [{ matchedIssues: [42] }] } };
    }
  };
  assert.equal(await jira.matchesIssueJql('TEST-1', 'priority = High'), true);
  assert.deepEqual(requests[0], { url: '/rest/api/3/jql/match', body: { issueIds: [42], jqls: ['priority = High'] } });
  (jira as any).client.post = async () => ({ data: { matches: [{ errors: ['invalid JQL'] }] } });
  await assert.rejects(jira.matchesIssueJql('TEST-1', 'broken'), /invalid JQL/);
});

test('several JQL queries are evaluated on one issue in one request; the error of one query is its own', async () => {
  const jira = client();
  const bodies: any[] = [];
  (jira as any).client = { post: async (_url: string, body: any) => {
    bodies.push(body);
    return { data: { matches: [{ matchedIssues: [42], errors: [] }, { matchedIssues: [], errors: ['bad field'] }, { matchedIssues: [] }] } };
  } };
  const [first, second, third, fourth] = await jira.matchIssueJqls('42', ['a', 'b', 'c', 'd']);
  assert.deepEqual([first, third], [true, false]);
  assert.match((second as Error).message, /bad field/);
  assert.match((fourth as Error).message, /missing result/);
  assert.deepEqual(bodies, [{ issueIds: [42], jqls: ['a', 'b', 'c', 'd'] }]);
});

test('comments include visibility properties and all pages', async () => {
  const jira = client();
  (jira as any).client = { get: async (_url: string, options: any) => {
    assert.equal(options.params.expand, 'properties');
    return { data: { total: 2, comments: [{ id: String(options.params.startAt + 1) }] } };
  } };
  assert.deepEqual((await jira.getComments('TEST-1')).map(c => c.id), ['1', '2']);
});

test('one comment and the right to browse a project: a 404 is an answer, every other failure is thrown', async () => {
  const jira = client();
  let answer: { status: number; data?: unknown; headers?: Record<string, string> } = { status: 200 };
  const seen: Array<[string, unknown]> = [];
  (jira as any).client.defaults.adapter = async (config: any) => {
    seen.push([config.url, config.params]);
    const response = { data: JSON.stringify(answer.data ?? {}), status: answer.status, statusText: '', headers: answer.headers ?? {}, config };
    if (answer.status >= 400) throw new axios.AxiosError(`Request failed with status code ${answer.status}`, 'ERR_BAD_REQUEST', config, undefined, response as any);
    return response;
  };
  answer = { status: 200, data: { id: '10' } };
  assert.equal((await jira.getComment('P-1', '10')).id, '10');
  answer = { status: 200, data: { permissions: { BROWSE_PROJECTS: { havePermission: true } } } };
  assert.equal(await jira.canBrowseProject('P'), true);
  assert.deepEqual(seen, [['/rest/api/3/issue/P-1/comment/10', undefined], ['/rest/api/3/mypermissions', { projectKey: 'P', permissions: 'BROWSE_PROJECTS' }]]);
  for (const permissions of [{ BROWSE_PROJECTS: { havePermission: false } }, {}]) {
    answer = { status: 200, data: { permissions } };
    assert.equal(await jira.canBrowseProject('P'), false);
  }
  answer = { status: 404 };
  assert.equal(await jira.getComment('P-1', '10'), null);
  assert.equal(await jira.canBrowseProject('P'), false);
  // Rejected credentials are answered with a 404 as well, and are no deletion.
  for (const [failure, status] of [[{ status: 404, headers: { 'X-Seraph-LoginReason': 'AUTHENTICATED_FAILED' } }, 401], [{ status: 403 }, 403], [{ status: 503 }, 503]] as const) {
    answer = failure;
    for (const call of [() => jira.getComment('P-1', '10'), () => jira.canBrowseProject('P')]) {
      await assert.rejects(call(), (error: any) => (error.response?.status ?? error.status) === status, String(status));
    }
  }
});

test('deleted comments are counted over every page of the issue history; edits, other changes and older deletions are not', async () => {
  const jira = client();
  const item = (fieldId: string, toString?: string | null) => ({ field: fieldId, fieldId, from: null, fromString: 'text', to: null, ...(toString === undefined ? {} : { toString }) });
  // Jira writes the offset without a colon.
  const at = (time: string, ...items: unknown[]) => ({ created: `2026-12-29T${time}.120+0100`, items });
  const pages = [[at('10:59:59', item('comment', null)), at('11:00:00', item('comment', null), item('status', null)), at('11:00:01', item('comment'))],
    [at('11:00:02', item('comment', 'still there')), { created: '2026-12-29T11:00:03.000+0100' }, at('11:00:04', item('comment', null))]];
  const offsets: number[] = [];
  (jira as any).client = { get: async (url: string, options: any) => {
    assert.equal(url, '/rest/api/3/issue/P-1/changelog');
    offsets.push(options.params.startAt);
    return { data: { values: pages[offsets.length - 1], isLast: offsets.length === pages.length } };
  } };
  assert.equal(await jira.countDeletedComments('P-1', new Date('2026-12-29T10:00:00.000Z')), 3);
  assert.deepEqual(offsets, [0, 3]);
  (jira as any).client = { get: async () => ({ data: {} }) };
  await assert.rejects(jira.countDeletedComments('P-1', new Date(0)), /Invalid Jira changelog response/);
});

test('creation status history checks all pages before accepting an unchanged status', async () => {
  const jira = client();
  const offsets: number[] = [];
  let secondPageItem: { field?: string; fieldId?: string } = { field: 'assignee' };
  (jira as any).client = {
    get: async (url: string, { params }: { params: { startAt: number } }) => {
      assert.equal(url, '/rest/api/3/issue/P-1/changelog');
      const { startAt } = params;
      offsets.push(startAt);
      return { data: { startAt, maxResults: 1, total: 2, isLast: startAt === 1,
        values: [{ id: String(startAt + 1), items: [startAt === 0 ? { fieldId: 'summary' } : secondPageItem] }] } };
    }
  };
  assert.equal(await jira.getCreationStatusHistory('P-1'), 'unchanged');
  secondPageItem = { fieldId: 'status', field: 'Localized status' };
  assert.equal(await jira.getCreationStatusHistory('P-1'), 'changed');
  assert.deepEqual(offsets, [0, 1, 0, 1]);
});

test('creation status history treats incomplete or unsupported responses as unknown and propagates rate limits', async () => {
  const jira = client();
  (jira as any).client = { get: async () => ({ data: { startAt: 0, maxResults: 100, total: 1, isLast: true, values: [] } }) };
  assert.equal(await jira.getCreationStatusHistory('P-1'), 'unknown');
  (jira as any).client = { get: async () => { throw { response: { status: 404 } }; } };
  assert.equal(await jira.getCreationStatusHistory('P-1'), 'unknown');
  (jira as any).client = { get: async () => { throw { response: { status: 429 } }; } };
  await assert.rejects(jira.getCreationStatusHistory('P-1'), (err: any) => err.response?.status === 429);
});

test('rate limit cooldown respects long and HTTP-date Retry-After values', () => {
  const classify = (value: string) => classifySyncError({ response: { status: 429, headers: { 'retry-after': value } } });
  assert.equal(classify('900').retryDelaySec, 900);
  const seconds = classify(new Date(Date.now() + 600_000).toUTCString()).retryDelaySec!;
  assert.ok(seconds >= 599 && seconds <= 600);
});

test('getAssignableUsers returns [] only for 403/404 and rethrows other errors', async () => {
  const jira = client();
  for (const status of [403, 404]) {
    (jira as any).client = { get: async () => { throw { response: { status } }; } };
    assert.deepEqual(await jira.getAssignableUsers('P'), []);
  }
  (jira as any).client = { get: async () => { throw { response: { status: 429 } }; } };
  await assert.rejects(jira.getAssignableUsers('P'), (error: any) => error.response.status === 429);
});

test('countIssues propagates errors from the legacy search fallback', async () => {
  const jira = client();
  (jira as any).client = { post: async (url: string) => { throw { response: { status: url.endsWith('approximate-count') ? 404 : 500 } }; } };
  await assert.rejects(jira.countIssues('project = P'), (error: any) => error.response.status === 500);
});

test('transitionIssueToStatus prefers matching target status to.name across all transitions before falling back to t.name', async () => {
  const jira = client();
  const posted: string[] = [];
  (jira as any).client = {
    get: async () => ({
      data: {
        transitions: [
          { id: '1', name: 'Done', to: { name: 'Cancelled' } },
          { id: '2', name: 'Complete Work', to: { name: 'Done' } },
          { id: '3', name: 'Reopen Only', to: { name: 'Open' } }
        ]
      }
    }),
    post: async (_url: string, body: any) => { posted.push(body.transition.id); }
  };

  assert.equal(await jira.transitionIssueToStatus('P-1', 'Done'), true);
  assert.deepEqual(posted, ['2']);

  // Falls back to t.name when no t.to.name matches
  assert.equal(await jira.transitionIssueToStatus('P-1', 'Reopen Only'), true);
  assert.deepEqual(posted, ['2', '3']);
});

test('getTransitions expands the screen fields only when asked; transitionIssue sends fields only when there are some', async () => {
  const jira = client();
  const gets: unknown[][] = [];
  const posts: Array<[string, unknown]> = [];
  (jira as any).client = {
    get: async (...args: unknown[]) => { gets.push(args); return { data: { transitions: [{ id: '3' }] } }; },
    post: async (url: string, body: unknown) => { posts.push([url, body]); }
  };
  assert.deepEqual(await jira.getTransitions('P-1'), [{ id: '3' }]);
  assert.deepEqual(await jira.getTransitions('P-1', { expandFields: true }), [{ id: '3' }]);
  assert.deepEqual(gets, [
    ['/rest/api/3/issue/P-1/transitions'],
    ['/rest/api/3/issue/P-1/transitions', { params: { expand: 'transitions.fields' } }]
  ]);

  await jira.transitionIssue('P-1', '111', { resolution: { id: '10005' } });
  await jira.transitionIssue('P-1', '3', {});
  await jira.transitionIssue('P-1', '3');
  assert.deepEqual(posts, [
    ['/rest/api/3/issue/P-1/transitions', { transition: { id: '111' }, fields: { resolution: { id: '10005' } } }],
    ['/rest/api/3/issue/P-1/transitions', { transition: { id: '3' } }],
    ['/rest/api/3/issue/P-1/transitions', { transition: { id: '3' } }]
  ]);
});

test('getComments paginates when total is omitted until a short page is returned', async () => {
  const jira = client();
  const calls: number[] = [];
  (jira as any).client = {
    get: async (_url: string, options: any) => {
      const startAt = options.params.startAt;
      calls.push(startAt);
      const count = startAt === 0 ? 100 : 25;
      return {
        data: {
          comments: Array.from({ length: count }, (_, i) => ({ id: String(startAt + i + 1) }))
        }
      };
    }
  };
  const comments = await jira.getComments('TEST-1');
  assert.deepEqual(calls, [0, 100]);
  assert.equal(comments.length, 125);
  assert.equal(comments[0].id, '1');
  assert.equal(comments[124].id, '125');
});


test('testConnection returns user on success and formats errors from errorMessages or message', async () => {
  const jira = client();
  (jira as any).client = {
    get: async (url: string) => {
      assert.equal(url, '/rest/api/3/myself');
      return { data: { accountId: 'acc-1', displayName: 'Sync Bot' } };
    }
  };
  assert.deepEqual(await jira.testConnection(), {
    success: true,
    user: { accountId: 'acc-1', displayName: 'Sync Bot' }
  });

  (jira as any).client = {
    get: async () => {
      throw { message: 'Request failed', response: { data: { errorMessages: ['Bad auth', 'Token expired'] } } };
    }
  };
  assert.deepEqual(await jira.testConnection(), {
    success: false,
    error: 'Bad auth, Token expired'
  });

  (jira as any).client = {
    get: async () => {
      throw new Error('ECONNREFUSED');
    }
  };
  assert.deepEqual(await jira.testConnection(), {
    success: false,
    error: 'ECONNREFUSED'
  });
});

test('metadata listing methods call expected endpoints and default falsy data to []', async () => {
  const jira = client();
  const seen: string[] = [];
  (jira as any).client = {
    get: async (url: string) => {
      seen.push(url);
      return { data: url === '/rest/api/3/project/search' ? { values: [{ id: url }], isLast: true } : [{ id: url }] };
    }
  };

  assert.deepEqual(await jira.getAllProjects(), { items: [{ id: '/rest/api/3/project/search' }], truncated: false });
  assert.deepEqual(await jira.getAllIssueTypes(), [{ id: '/rest/api/3/issuetype' }]);
  assert.deepEqual(await jira.getAllStatuses(), [{ id: '/rest/api/3/status' }]);
  assert.deepEqual(await jira.getAllPriorities(), [{ id: '/rest/api/3/priority' }]);
  assert.deepEqual(seen, [
    '/rest/api/3/project/search',
    '/rest/api/3/issuetype',
    '/rest/api/3/status',
    '/rest/api/3/priority'
  ]);

  const empty = client();
  (empty as any).client = { get: async () => ({ data: null }) };
  assert.deepEqual(await empty.getAllProjects(), { items: [], truncated: false });
  (jira as any).client = { get: async () => ({ data: null }) };
  assert.deepEqual(await jira.getAllIssueTypes(), []);
  assert.deepEqual(await jira.getAllStatuses(), []);
  assert.deepEqual(await jira.getAllPriorities(), []);
});

test('getAllProjects pages /project/search by the count Jira returned until isLast, total or an empty page', async () => {
  const pages = (sizes: number[], last: (page: number) => Record<string, unknown>) => {
    const jira = client();
    const params: any[] = [];
    (jira as any).client = {
      get: async (url: string, config: any) => {
        assert.equal(url, '/rest/api/3/project/search');
        params.push(config.params);
        const page = params.length - 1;
        return { data: { values: Array.from({ length: sizes[page] ?? 0 }, (_, i) => ({ key: `P${page}_${i}` })), ...last(page) } };
      }
    };
    return { jira, params };
  };

  // Jira caps maxResults at 50 here: the next page starts after what came back, and isLast ends it.
  const byIsLast = pages([50, 50, 3], page => ({ isLast: page === 2 }));
  const projects = await byIsLast.jira.getAllProjects();
  assert.equal(projects.items.length, 103);
  assert.equal(projects.truncated, false);
  assert.deepEqual(byIsLast.params, [0, 50, 100].map(startAt => ({ startAt, maxResults: 100 })));

  const byTotal = pages([100, 20], () => ({ total: 120 }));
  assert.equal((await byTotal.jira.getAllProjects()).items.length, 120);
  assert.equal(byTotal.params.length, 2);

  const byEmptyPage = pages([100], () => ({}));
  assert.equal((await byEmptyPage.jira.getAllProjects()).items.length, 100);
  assert.equal(byEmptyPage.params.length, 2);
});

test('getAllProjects stops after 100 pages and says it is truncated', async () => {
  const jira = client();
  let calls = 0;
  (jira as any).client = { get: async () => { calls++; return { data: { values: Array.from({ length: 100 }, (_, i) => ({ key: `P${calls}_${i}` })), isLast: false } }; } };
  const projects = await jira.getAllProjects();
  assert.equal(calls, 100);
  assert.equal(projects.items.length, 10_000);
  assert.equal(projects.truncated, true);
});

test('getAllProjects falls back to the unpaged /project only when the first /project/search page is 404 or 405', async () => {
  for (const status of [404, 405]) {
    const jira = client();
    const seen: string[] = [];
    (jira as any).client = {
      get: async (url: string) => {
        seen.push(url);
        if (url === '/rest/api/3/project/search') throw { response: { status } };
        return { data: [{ key: 'DC' }] };
      }
    };
    assert.deepEqual(await jira.getAllProjects(), { items: [{ key: 'DC' }], truncated: false });
    assert.deepEqual(seen, ['/rest/api/3/project/search', '/rest/api/3/project']);
  }

  const later = client();
  (later as any).client = {
    get: async (url: string, config: any) => {
      if (url !== '/rest/api/3/project/search') assert.fail(`Unexpected request to ${url}`);
      if (config.params.startAt > 0) throw { response: { status: 404 } };
      return { data: { values: [{ key: 'A' }], isLast: false } };
    }
  };
  await assert.rejects(later.getAllProjects(), (error: any) => error.response.status === 404);

  const limited = client();
  (limited as any).client = { get: async (url: string) => { if (url !== '/rest/api/3/project/search') assert.fail(url); throw { response: { status: 429 } }; } };
  await assert.rejects(limited.getAllProjects(), (error: any) => error.response.status === 429);
});

test('getAllProjects sends no page to a site paused for its rate limit', async () => {
  const pause = new RateLimitPause();
  const jira = new JiraClient({ baseUrl: 'https://example.invalid', email: 'test', apiToken: 'test' }, { connectionId: 'jira-1', rateLimits: pause });
  let calls = 0;
  (jira as any).client = {
    get: async () => {
      calls++;
      pause.pause('jira-1', 30); // the sync hit the limit while this page was in flight
      return { data: { values: [{ key: 'A' }], isLast: false } };
    }
  };
  await assert.rejects(jira.getAllProjects(), /Jira site is rate limited/);
  assert.equal(calls, 1);
});

test('getAllProjects is reused for 60 seconds and a failed read is not cached', async t => {
  let now = 7_000_000;
  t.mock.method(Date, 'now', () => now);
  const jira = client();
  let calls = 0;
  let fail = false;
  (jira as any).client = {
    get: async () => {
      calls++;
      if (fail) throw { response: { status: 500 } };
      return { data: { values: [{ key: `P${calls}` }], isLast: true } };
    }
  };
  const first = await jira.getAllProjects();
  assert.equal(await jira.getAllProjects(), first);
  now += 60_000;
  fail = true;
  await assert.rejects(jira.getAllProjects(), (error: any) => error.response.status === 500);
  fail = false;
  assert.deepEqual((await jira.getAllProjects()).items, [{ key: 'P3' }]);
  assert.equal(calls, 3);
});

test('getIssue encodes key and requests expected expand parameters', async () => {
  const jira = client();
  let capturedUrl = '';
  let capturedParams: any;
  (jira as any).client = {
    get: async (url: string, config: any) => {
      capturedUrl = url;
      capturedParams = config?.params;
      return { data: { id: '10', key: 'PRJ-10' } };
    }
  };

  const issue = await jira.getIssue('PRJ 10');
  assert.equal(capturedUrl, '/rest/api/3/issue/PRJ%2010');
  assert.deepEqual(capturedParams, { expand: 'renderedFields,transitions,names,schema' });
  assert.deepEqual(issue, { id: '10', key: 'PRJ-10' });
});

test('findCreationMarker validates marker, filters matches, paginates with cursor and offset, and enforces safety limits', async t => {
  const marker = `syncintent${'a1b2c3d4'.repeat(4)}`;

  await t.test('rejects invalid marker formats', async () => {
    const jira = client();
    for (const bad of ['', 'syncintent123', `syncintent${'A'.repeat(32)}`, `other${'a'.repeat(32)}`]) {
      await assert.rejects(jira.findCreationMarker(bad), /Invalid creation marker/);
    }
  });

  await t.test('single-page match filters non-matching issues', async () => {
    const jira = client();
    (jira as any).client = {
      post: async (url: string, body: any) => {
        assert.equal(url, '/rest/api/3/search/jql');
        assert.equal(body.jql, `description ~ "${marker}"`);
        assert.deepEqual(body.fields, ['description']);
        return {
          data: {
            isLast: true,
            issues: [
              { id: '1', key: 'P-1', fields: { description: 'no marker here' } },
              {
                id: '2',
                key: 'P-2',
                fields: {
                  description: {
                    type: 'doc',
                    version: 1,
                    content: [{ type: 'paragraph', content: [{ type: 'text', text: `created [${marker}]` }] }]
                  }
                }
              }
            ]
          }
        };
      }
    };
    assert.deepEqual(await jira.findCreationMarker(marker), [{ id: '2', key: 'P-2' }]);
  });

  await t.test('multi-page Cloud cursor pagination', async () => {
    const jira = client();
    const tokens: Array<string | undefined> = [];
    (jira as any).client = {
      post: async (_url: string, body: any) => {
        tokens.push(body.nextPageToken);
        if (!body.nextPageToken) {
          return {
            data: {
              isLast: false,
              nextPageToken: 'cursor-2',
              issues: [{ id: '10', key: 'P-10', fields: { description: 'unrelated' } }]
            }
          };
        }
        return {
          data: {
            isLast: true,
            issues: [{ id: '11', key: 'P-11', fields: { description: marker } }]
          }
        };
      }
    };
    assert.deepEqual(await jira.findCreationMarker(marker), [{ id: '11', key: 'P-11' }]);
    assert.deepEqual(tokens, [undefined, 'cursor-2']);
  });

  await t.test('multi-page offset pagination when nextPageToken is absent (legacy fallback)', async () => {
    const jira = client();
    const starts: number[] = [];
    (jira as any).client = {
      post: async (url: string, body: any) => {
        if (url === '/rest/api/3/search/jql') {
          throw { response: { status: 404 } };
        }
        starts.push(body.startAt);
        if (body.startAt === 0) {
          return {
            data: {
              total: 3,
              issues: [
                { id: '1', key: 'P-1', fields: { description: 'none' } },
                { id: '2', key: 'P-2', fields: { description: marker } }
              ]
            }
          };
        }
        return {
          data: {
            total: 3,
            issues: [{ id: '3', key: 'P-3', fields: { description: 'none' } }]
          }
        };
      }
    };
    assert.deepEqual(await jira.findCreationMarker(marker), [{ id: '2', key: 'P-2' }]);
    assert.deepEqual(starts, [0, 2]);
  });

  await t.test('detects repeated cursor loops', async () => {
    const jira = client();
    let page = 0;
    (jira as any).client = {
      post: async () => {
        page++;
        return {
          data: {
            isLast: false,
            nextPageToken: 'stuck-cursor',
            issues: [{ id: String(page), key: `P-${page}`, fields: { description: 'x' } }]
          }
        };
      }
    };
    await assert.rejects(jira.findCreationMarker(marker), /Repeated Jira search cursor/);
  });

  await t.test('rejects duplicate issue IDs across pages and missing issue IDs', async () => {
    const jira = client();
    let page = 0;
    (jira as any).client = {
      post: async () => {
        page++;
        return {
          data: {
            isLast: false,
            nextPageToken: `tok-${page}`,
            issues: [{ id: '99', key: 'P-99', fields: { description: 'x' } }]
          }
        };
      }
    };
    await assert.rejects(jira.findCreationMarker(marker), /Invalid or repeated Jira issue in creation scan/);

    (jira as any).client = {
      post: async () => ({ data: { isLast: true, issues: [{ key: 'P-1', fields: {} }] } })
    };
    await assert.rejects(jira.findCreationMarker(marker), /Invalid or repeated Jira issue in creation scan/);
  });

  await t.test('rejects incomplete scan with empty issues and no cursor', async () => {
    const jira = client();
    (jira as any).client = {
      post: async (url: string) => {
        if (url === '/rest/api/3/search/jql') throw { response: { status: 404 } };
        return { data: { total: 5, issues: [] } };
      }
    };
    await assert.rejects(jira.findCreationMarker(marker), /Incomplete Jira creation marker search/);
  });

  await t.test('enforces 100-page scan cap and propagates transport errors', async () => {
    const jira = client();
    let page = 0;
    (jira as any).client = {
      post: async () => {
        page++;
        return {
          data: {
            isLast: false,
            nextPageToken: `cursor-${page}`,
            issues: [{ id: String(page), key: `P-${page}`, fields: { description: 'other' } }]
          }
        };
      }
    };
    await assert.rejects(jira.findCreationMarker(marker), /Jira creation scan exceeded 100 pages/);
    assert.equal(page, 100);

    (jira as any).client = {
      post: async () => {
        throw { response: { status: 503 }, message: 'Unavailable' };
      }
    };
    await assert.rejects(jira.findCreationMarker(marker), (err: any) => err.response?.status === 503);
  });
});

test('searchIssues reads a Cloud page without isLast as the last only when it carries no token, empty or not (JFSHD-188)', async () => {
  const jira = client();
  const isLast = async (data: Record<string, unknown>) => {
    (jira as any).client = { post: async () => ({ data }) };
    return (await jira.searchIssues('project = P', 0, 50, ['summary'], undefined, false)).isLast;
  };
  assert.equal(await isLast({ issues: [], nextPageToken: 't' }), false);
  assert.equal(await isLast({ issues: [] }), true);
  assert.equal(await isLast({ issues: [], nextPageToken: 't', isLast: true }), true);
});

test('findCreationMarker reads on past an empty Cloud page with a token and no isLast (JFSHD-188)', async () => {
  const marker = `syncintent${'a1b2c3d4'.repeat(4)}`;
  const jira = client();
  const tokens: Array<string | undefined> = [];
  (jira as any).client = {
    post: async (_url: string, body: any) => {
      tokens.push(body.nextPageToken);
      if (!body.nextPageToken) return { data: { issues: [], nextPageToken: 'cursor-2' } };
      const description = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: `created [${marker}]` }] }] };
      return { data: { isLast: true, issues: [{ id: '2', key: 'P-2', fields: { description } }] } };
    }
  };
  assert.deepEqual(await jira.findCreationMarker(marker), [{ id: '2', key: 'P-2' }]);
  assert.deepEqual(tokens, [undefined, 'cursor-2']);
});

test('searchIssues handles Cloud cursor pagination, countTotal fallback, legacy 404/405 fallback, and malformed payloads', async t => {
  await t.test('Cloud cursor pagination uses countIssues on first page and falls back to issues.length if count fails', async () => {
    const jira = client();
    const calls: any[] = [];
    (jira as any).client = {
      post: async (url: string, body: any) => {
        calls.push({ url, body });
        if (url === '/rest/api/3/search/jql' && !body.nextPageToken) {
          return { data: { issues: [{ id: '1' }], nextPageToken: 't2' } };
        }
        if (url === '/rest/api/3/search/approximate-count') {
          return { data: { count: 12 } };
        }
        return { data: { issues: [{ id: '2' }], isLast: true } };
      }
    };

    const page1 = await jira.searchIssues('project = P');
    assert.equal(page1.total, 12);
    assert.equal(page1.nextPageToken, 't2');
    assert.equal(page1.isLast, false);

    const page2 = await jira.searchIssues('project = P', 0, 50, ['summary'], 't2');
    assert.equal(page2.total, 1);
    assert.equal(page2.isLast, true);
    assert.equal(calls.filter(c => c.url.endsWith('approximate-count')).length, 1);

    // When countIssues fails, total falls back to issues.length
    (jira as any).client = {
      post: async (url: string) => {
        if (url === '/rest/api/3/search/jql') return { data: { issues: [{ id: '1' }, { id: '2' }] } };
        throw { response: { status: 500 } };
      }
    };
    const withCountErr = await jira.searchIssues('project = P');
    assert.equal(withCountErr.total, 2);
    assert.equal(withCountErr.isLast, true);
  });

  await t.test('Cloud search throws on malformed response and propagates non-404/405 errors', async () => {
    const jira = client();
    (jira as any).client = { post: async () => ({ data: { issues: 'not-an-array' } }) };
    await assert.rejects(jira.searchIssues('project = P'), /Invalid Jira search response: missing issues array/);

    (jira as any).client = { post: async () => ({ data: { issues: [{ id: '1' }], isLast: false } }) };
    await assert.rejects(jira.searchIssues('project = P'), /non-final page is missing nextPageToken/);

    (jira as any).client = { post: async () => { throw { response: { status: 401 } }; } };
    await assert.rejects(jira.searchIssues('project = P'), (err: any) => err.response?.status === 401);
  });

  await t.test('falls back to /rest/api/3/search on 404 and 405 and validates legacy payload', async () => {
    for (const status of [404, 405]) {
      const jira = client();
      (jira as any).client = {
        post: async (url: string, body: any) => {
          if (url === '/rest/api/3/search/jql') throw { response: { status } };
          assert.equal(url, '/rest/api/3/search');
          assert.equal(body.startAt, 1);
          assert.equal(body.maxResults, 2);
          return { data: { total: 5, issues: [{ id: '2' }, { id: '3' }] } };
        }
      };
      const res = await jira.searchIssues('project = P', 1, 2, ['summary']);
      assert.deepEqual(res, { total: 5, issues: [{ id: '2' }, { id: '3' }], isLast: false });
    }

    const jira = client();
    (jira as any).client = {
      post: async (url: string) => {
        if (url === '/rest/api/3/search/jql') throw { response: { status: 404 } };
        return { data: { total: 'bad', issues: [] } };
      }
    };
    await assert.rejects(jira.searchIssues('project = P'), /Invalid Jira offset search response: missing total/);

    (jira as any).client = {
      post: async (url: string) => {
        if (url === '/rest/api/3/search/jql') throw { response: { status: 404 } };
        return { data: { total: 1, issues: null } };
      }
    };
    await assert.rejects(jira.searchIssues('project = P'), /Invalid Jira search response: missing issues array/);
  });
});

test('countIssues uses approximate-count and falls back on 404/405/410 or missing count', async () => {
  const jira = client();
  (jira as any).client = {
    post: async (url: string) => {
      assert.equal(url, '/rest/api/3/search/approximate-count');
      return { data: { count: 77 } };
    }
  };
  assert.equal(await jira.countIssues('project = P'), 77);

  for (const status of [404, 405, 410]) {
    (jira as any).client = {
      post: async (url: string, body: any) => {
        if (url === '/rest/api/3/search/approximate-count') throw { response: { status } };
        assert.equal(url, '/rest/api/3/search');
        assert.equal(body.maxResults, 0);
        return { data: { total: 19 } };
      }
    };
    assert.equal(await jira.countIssues('project = P'), 19);
  }

  // Non-numeric count also falls back to legacy /search; missing total defaults to 0
  (jira as any).client = {
    post: async (url: string) => (url.endsWith('approximate-count') ? { data: {} } : { data: {} })
  };
  assert.equal(await jira.countIssues('project = P'), 0);

  // Non-fallback status rethrows immediately
  let calls = 0;
  (jira as any).client = {
    post: async () => {
      calls++;
      throw { response: { status: 403 } };
    }
  };
  await assert.rejects(jira.countIssues('project = P'), (err: any) => err.response?.status === 403);
  assert.equal(calls, 1);
});

test('getEditMeta caches within TTL, expires after TTL, evicts past 200 entries, and returns {} on error', async t => {
  const jira = client();
  let now = 5_000_000;
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  (jira as any).client = {
    get: async (url: string) => {
      calls++;
      const key = url.split('/')[5];
      return { data: { fields: { [`cf_${key}`]: { name: key } } } };
    }
  };

  // Cache hit within TTL
  const first = await jira.getEditMeta('P-1');
  assert.deepEqual(first, { 'cf_P-1': { name: 'P-1' } });
  assert.deepEqual(await jira.getEditMeta('P-1'), first);
  assert.equal(calls, 1);

  // Expiry after 5-minute TTL
  now += 5 * 60 * 1000;
  await jira.getEditMeta('P-1');
  assert.equal(calls, 2);

  // Fill remaining 199 slots up to 200, then insert P-201 -> oldest (P-1) evicted
  for (let i = 2; i <= 200; i++) {
    await jira.getEditMeta(`P-${i}`);
  }
  assert.equal((jira as any).editMetaCache.size, 200);
  await jira.getEditMeta('P-201');
  assert.equal((jira as any).editMetaCache.size, 200);
  assert.equal((jira as any).editMetaCache.has('P-1'), false);
  assert.equal((jira as any).editMetaCache.has('P-2'), true);

  // When entries have expired at cap, expired entries are purged before adding new one
  now += 5 * 60 * 1000;
  await jira.getEditMeta('P-202');
  assert.equal((jira as any).editMetaCache.size, 1);
  assert.equal((jira as any).editMetaCache.has('P-202'), true);

  // Transport failure returns {} and is not cached; validateFieldsAgainstEditMeta passes all fields
  const callsBeforeErr = calls;
  (jira as any).client = {
    get: async () => {
      calls++;
      throw new Error('forbidden');
    }
  };
  assert.deepEqual(await jira.getEditMeta('P-ERR'), {});
  assert.deepEqual(await jira.getEditMeta('P-ERR'), {});
  assert.equal(calls, callsBeforeErr + 2);

  const passthrough = await jira.validateFieldsAgainstEditMeta('P-ERR', { summary: 'A', customfield_1: 'X' });
  assert.deepEqual(passthrough, { validFields: { summary: 'A', customfield_1: 'X' }, droppedFields: [] });
});

test('createIssue and updateIssue support optional fields, ADF passthrough, and undefined description', async () => {
  const jira = client();
  const requests: any[] = [];
  (jira as any).client = {
    post: async (url: string, body: any) => {
      requests.push({ method: 'POST', url, body });
      return { data: { id: '1', key: 'P-1' } };
    },
    put: async (url: string, body: any) => {
      requests.push({ method: 'PUT', url, body });
    }
  };

  await jira.createIssue({
    projectKey: 'PRJ',
    issueType: 'Sub-task',
    summary: 'Child',
    parentKey: 'PRJ-1',
    priorityName: 'High',
    assigneeAccountId: 'acc-9',
    customFields: { customfield_10010: 'val' }
  });
  assert.deepEqual(requests[0].body.fields, {
    project: { key: 'PRJ' },
    issuetype: { name: 'Sub-task' },
    summary: 'Child',
    customfield_10010: 'val',
    parent: { key: 'PRJ-1' },
    priority: { name: 'High' },
    assignee: { accountId: 'acc-9' }
  });

  const adfDoc = { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'ADF' }] }] };
  await jira.updateIssue('PRJ 1', { summary: 'New' });
  assert.equal(requests[1].url, '/rest/api/3/issue/PRJ%201');
  assert.equal('description' in requests[1].body.fields, false);

  await jira.updateIssue('PRJ-1', {}, adfDoc);
  assert.deepEqual(requests[2].body.fields.description, adfDoc);
});

test('getTransitions, transitionIssueToStatus false path, and createRemoteLink', async () => {
  const jira = client();
  let postCount = 0;
  (jira as any).client = {
    get: async () => ({ data: {} }),
    post: async (url: string, body: any) => {
      postCount++;
      return { data: { url, body } };
    }
  };

  assert.deepEqual(await jira.getTransitions('P-1'), []);
  assert.equal(await jira.transitionIssueToStatus('P-1', 'Nonexistent'), false);
  assert.equal(postCount, 0);

  const link = await jira.createRemoteLink('P-1', 'https://help.example/tickets/5', 'Ticket #5');
  assert.equal(link.url, '/rest/api/3/issue/P-1/remotelink');
  assert.equal(link.body.globalId, 'freshworks:https://help.example/tickets/5');
  assert.equal(link.body.object.summary, 'Linked Ticket');
  assert.equal(link.body.object.icon.url16x16, 'https://freshservice.com/favicon.ico');
  assert.equal(link.body.application.type, 'com.freshworks.freshservice');
  const deskLink = await jira.createRemoteLink('P-1', 'https://help.example/a/tickets/5', 'Ticket #5', undefined,
    { applicationType: 'com.freshworks.freshdesk', iconUrl: 'https://freshdesk.com/favicon.ico' });
  assert.equal(deskLink.body.application.type, 'com.freshworks.freshdesk');
  assert.equal(deskLink.body.object.icon.url16x16, 'https://freshdesk.com/favicon.ico');
  assert.equal(deskLink.body.application.name, 'Freshworks Ticket');
  assert.equal(deskLink.body.globalId, 'freshworks:https://help.example/a/tickets/5');

  (jira as any).client.post = async () => { throw new Error('boom'); };
  assert.equal(await jira.createRemoteLink('P-1', 'https://help.example/tickets/5', 'Ticket #5', 'Summary', { applicationType: 'x', iconUrl: 'https://icon' }), null);
});

test('matchesIssueJql handles invalid IDs, missing match entry, and false match', async () => {
  const jira = client();
  (jira as any).client = { get: async () => ({ data: { id: 'not-a-number' } }) };
  await assert.rejects(jira.matchesIssueJql('P-1', 'project = P'), /Invalid Jira issue ID/);

  (jira as any).client = {
    get: async () => ({ data: { id: '55' } }),
    post: async () => ({ data: { matches: [] } })
  };
  await assert.rejects(jira.matchesIssueJql('P-1', 'project = P'), /missing result/);

  (jira as any).client.post = async () => ({ data: { matches: [{ matchedIssues: [99] }] } });
  assert.equal(await jira.matchesIssueJql('P-1', 'project = P'), false);
});

test('addComment, updateComment, getComments validation, and addAttachment', async () => {
  const jira = client();
  const requests: any[] = [];
  (jira as any).client = {
    post: async (url: string, body: any, config?: any) => {
      requests.push({ method: 'POST', url, body, config });
      return { data: { id: 'c-1' } };
    },
    put: async (url: string, body: any) => {
      requests.push({ method: 'PUT', url, body });
      return { data: { id: 'c-1', updated: true } };
    },
    get: async () => ({ data: { comments: null } })
  };

  await jira.addComment('P-1', 'Hello', true);
  assert.equal(requests[0].url, '/rest/api/3/issue/P-1/comment');
  assert.deepEqual(requests[0].body.properties, [{ key: 'sd.public.comment', value: { internal: true } }]);

  const adfBody = { type: 'doc', version: 1, content: [] };
  await jira.addComment('P-1', adfBody, false);
  assert.deepEqual(requests[1].body, { body: adfBody });

  const updated = await jira.updateComment('P-1', '100', adfBody);
  assert.deepEqual(updated, { id: 'c-1', updated: true });
  assert.equal(requests[2].url, '/rest/api/3/issue/P-1/comment/100');
  assert.deepEqual(requests[2].body, { body: adfBody });

  await assert.rejects(jira.getComments('P-1'), /Invalid Jira comment listing response/);

  await jira.addAttachment('P-1', 'note.txt', Buffer.from('payload-bytes'));
  assert.equal(requests[3].url, '/rest/api/3/issue/P-1/attachments');
  assert.equal(requests[3].config.headers['X-Atlassian-Token'], 'no-check');
  assert.match(requests[3].config.headers['content-type'], /multipart\/form-data; boundary=/);
  const formText = requests[3].body.getBuffer().toString();
  assert.match(formText, /filename="note\.txt"/);
  assert.match(formText, /payload-bytes/);
});

test('downloadAttachment uses configured baseUrl and Basic auth over HTTP and rejects unapproved URLs', async t => {
  let seenAuth: string | undefined;
  const server = http.createServer((req, res) => {
    seenAuth = req.headers.authorization;
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(Buffer.from('jira-attachment-bytes'));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });

  const { port } = server.address() as AddressInfo;
  const jira = new JiraClient({ baseUrl: `http://127.0.0.1:${port}`, email: 'bot@example.com', apiToken: 'secret-tok' });
  const buf = await jira.downloadAttachment('/rest/api/3/attachment/content/42');
  assert.equal(buf.toString(), 'jira-attachment-bytes');
  assert.equal(seenAuth, `Basic ${Buffer.from('bot@example.com:secret-tok').toString('base64')}`);

  await assert.rejects(jira.downloadAttachment('/rest/api/3/myself'), /Attachment URL rejected/);
});

test('a cloud ID routes REST calls and attachment downloads through the Atlassian API gateway', () => {
  const site = new JiraClient({ baseUrl: 'https://tenant.atlassian.net/', email: 'bot@example.com', apiToken: 'tok' });
  assert.equal((site as any).client.defaults.baseURL, 'https://tenant.atlassian.net');
  assert.equal((site as any).apiBase, 'https://tenant.atlassian.net');
  const gateway = new JiraClient({ baseUrl: 'https://tenant.atlassian.net', email: 'sa@serviceaccount.atlassian.com', apiToken: 'tok', cloudId: 'fff89a1a-52c8-ecosystem' });
  assert.equal((gateway as any).client.defaults.baseURL, 'https://api.atlassian.com/ex/jira/fff89a1a-52c8-ecosystem');
  assert.equal((gateway as any).apiBase, 'https://api.atlassian.com/ex/jira/fff89a1a-52c8-ecosystem');
  assert.equal((gateway as any).client.defaults.headers.Authorization, `Basic ${Buffer.from('sa@serviceaccount.atlassian.com:tok').toString('base64')}`);
  for (const cloudId of ['', '../x', 'a/b', 'a?b', 'x'.repeat(101)]) {
    assert.throws(() => new JiraClient({ baseUrl: 'https://tenant.atlassian.net', email: 'e', apiToken: 't', cloudId }), /Invalid Jira cloud ID/, cloudId);
  }
});

test('testConnection reports the HTTP status of a rejected credential', async () => {
  const jira = client();
  (jira as any).client = { get: async () => { throw { message: 'Request failed with status code 401', response: { status: 401, data: {} } }; } };
  assert.deepEqual(await jira.testConnection(), { success: false, error: 'Request failed with status code 401', status: 401 });
});

test('resolveCloudId reads tenant_info anonymously from Atlassian Cloud sites only', async t => {
  const get = t.mock.method(axios, 'get', async (): Promise<any> => ({ data: { cloudId: 'fff89a1a-52c8-ecosystem' } }));
  assert.equal(await JiraClient.resolveCloudId('https://Tenant.atlassian.net/some/path'), 'fff89a1a-52c8-ecosystem');
  assert.equal(get.mock.calls.length, 1);
  const [url, options] = get.mock.calls[0].arguments as [string, any];
  assert.equal(url, 'https://tenant.atlassian.net/_edge/tenant_info');
  assert.equal(options.maxRedirects, 0);
  assert.equal(options.headers, undefined);
  assert.ok(options.timeout > 0 && options.maxContentLength > 0);

  for (const baseUrl of ['http://tenant.atlassian.net', 'https://tenant.atlassian.net:8443', 'https://u:p@tenant.atlassian.net',
    'https://jira.example.com', 'https://atlassian.net.evil.com', 'https://tenant.jira.com', 'not a url']) {
    await assert.rejects(JiraClient.resolveCloudId(baseUrl), /site URL/, baseUrl);
  }
  assert.equal(get.mock.calls.length, 1);

  for (const data of [{}, { cloudId: '' }, { cloudId: '../x' }, { cloudId: 42 }, 'cloudId']) {
    get.mock.mockImplementation(async (): Promise<any> => ({ data }));
    await assert.rejects(JiraClient.resolveCloudId('https://tenant.atlassian.net'), /valid cloud ID/, JSON.stringify(data));
  }
});

test('getProjectFieldsAndStatuses aggregates endpoints and falls back when priority fails', async () => {
  const jira = client();
  (jira as any).client = {
    get: async (url: string) => {
      if (url === '/rest/api/3/project/PRJ') return { data: { key: 'PRJ', issueTypes: [{ id: '1', name: 'Task' }] } };
      if (url === '/rest/api/3/project/PRJ/statuses') return { data: [{ id: '1', statuses: [] }] };
      if (url === '/rest/api/3/field') return { data: [{ id: 'summary', name: 'Summary' }] };
      if (url === '/rest/api/3/priority') return { data: [{ id: '1', name: 'High' }] };
      throw new Error(`Unexpected ${url}`);
    }
  };
  assert.deepEqual(await jira.getProjectFieldsAndStatuses('PRJ'), {
    project: { key: 'PRJ', issueTypes: [{ id: '1', name: 'Task' }] },
    statuses: [{ id: '1', statuses: [] }],
    fields: [{ id: 'summary', name: 'Summary' }],
    priorities: [{ id: '1', name: 'High' }],
    issueTypes: [{ id: '1', name: 'Task' }]
  });

  (jira as any).client = {
    get: async (url: string) => {
      if (url === '/rest/api/3/priority') throw { response: { status: 403 } };
      if (url === '/rest/api/3/project/PRJ') return { data: { key: 'PRJ' } };
      return { data: [] };
    }
  };
  const fallback = await jira.getProjectFieldsAndStatuses('PRJ');
  assert.deepEqual(fallback.priorities, []);
  assert.deepEqual(fallback.issueTypes, []);
});

test('a paced Jira client waits after X-RateLimit-NearLimit and tags the attachment metadata error with its connection', async t => {
  const reset = new Date(Date.now() + 40_000).toISOString();
  const server = http.createServer((req, res) => {
    if (req.url?.startsWith('/rest/api/3/attachment/content/5')) {
      res.writeHead(429, { 'Retry-After': '7', 'X-RateLimit-Reset': reset, Location: 'https://api.media.atlassian.com/secret' });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'X-RateLimit-NearLimit': 'true' });
    res.end(JSON.stringify({ accountId: 'bot' }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const { port } = server.address() as AddressInfo;
  let clock = 1_000_250;
  const slept: number[] = [];
  const rateLimits = new RateLimitPause(() => clock, async ms => { slept.push(ms); clock += ms; });
  const jira = new JiraClient({ baseUrl: `http://127.0.0.1:${port}`, email: 'e', apiToken: 't' }, { connectionId: 'jira-1', rateLimits });

  assert.equal((await jira.testConnection()).success, true);
  assert.equal((await jira.testConnection()).success, true);
  assert.deepEqual(slept, [750]); // the burst limit is per second: wait for the next one

  const err: any = await jira.getAttachmentMediaId('5').catch(e => e);
  assert.equal(err.connectionId, 'jira-1');
  assert.equal(err.response.status, 429);
  assert.deepEqual(err.response.headers, { 'retry-after': '7', 'x-ratelimit-reset': reset });
  assert.equal(classifySyncError(err).retryDelaySec, 7);
});

test('getCreateFieldMeta finds the issue type by name across pages and maps the create screen by field id, cached for 5 minutes', async t => {
  const jira = client();
  let now = 9_000_000;
  t.mock.method(Date, 'now', () => now);
  const requests: Array<{ url: string; startAt: number }> = [];
  const typePages = [
    { issueTypes: [{ id: '1', name: 'Bug' }, { id: '2', name: 'Story' }], total: 3, isLast: false },
    { issueTypes: [{ id: '3', name: 'Service Request' }], total: 3, isLast: true }
  ];
  (jira as any).client = {
    get: async (url: string, options: any) => {
      requests.push({ url, startAt: options.params.startAt });
      if (url === '/rest/api/3/issue/createmeta/P%20X/issuetypes') return { data: typePages[options.params.startAt === 0 ? 0 : 1] };
      assert.equal(url, '/rest/api/3/issue/createmeta/P%20X/issuetypes/3');
      return { data: options.params.startAt === 0
        ? { fields: [
          { fieldId: 'summary', name: 'Summary', required: true, schema: { type: 'string', system: 'summary' } },
          { fieldId: 'customfield_1', name: 'Tier', schema: { type: 'option' }, allowedValues: [{ id: '10', value: 'Gold' }] }
        ], isLast: false }
        : { fields: [{ key: 'customfield_2', name: 'Notes', schema: { type: 'string', custom: 'x:textarea' } }], isLast: true } };
    }
  };

  const meta = await jira.getCreateFieldMeta('P X', 'service REQUEST');
  assert.deepEqual(Object.keys(meta!), ['summary', 'customfield_1', 'customfield_2']);
  assert.deepEqual(meta!.customfield_1, {
    fieldId: 'customfield_1', name: 'Tier', required: false, hasDefaultValue: false,
    schema: { type: 'option' }, allowedValues: [{ id: '10', value: 'Gold' }]
  });
  assert.equal(meta!.summary.required, true);
  assert.deepEqual(meta!.customfield_2.schema, { type: 'string', custom: 'x:textarea' });
  assert.deepEqual(requests.map(r => [r.url.split('/').pop(), r.startAt]), [['issuetypes', 0], ['issuetypes', 2], ['3', 0], ['3', 2]]);

  // Cached per project and issue type name (case-insensitive) within the TTL.
  assert.equal(await jira.getCreateFieldMeta('P X', 'Service Request'), meta);
  assert.equal(requests.length, 4);
  now += 5 * 60 * 1000;
  await jira.getCreateFieldMeta('P X', 'Service Request');
  assert.equal(requests.length, 8, 'read again after the TTL');
});

test('getCreateFieldMeta reads issue types from values and stops on an empty page or the total', async () => {
  const jira = client();
  const starts: number[] = [];
  (jira as any).client = {
    get: async (url: string, options: any) => {
      if (url.endsWith('/issuetypes')) {
        starts.push(options.params.startAt);
        return { data: starts.length === 1 ? { values: [{ id: '7', name: 'Task' }] } : { values: [] } };
      }
      return { data: { values: [{ fieldId: 'summary', name: 'Summary' }], isLast: true } };
    }
  };
  assert.deepEqual(Object.keys((await jira.getCreateFieldMeta('P', 'task'))!), ['summary']);
  assert.deepEqual(starts, [0, 1]);

  const totals: number[] = [];
  (jira as any).client = {
    get: async (url: string, options: any) => {
      if (url.endsWith('/issuetypes')) {
        totals.push(options.params.startAt);
        return { data: { issueTypes: [{ id: '8', name: 'Epic' }], total: 1 } };
      }
      return { data: { fields: [], isLast: true } };
    }
  };
  assert.deepEqual(await jira.getCreateFieldMeta('Q', 'Epic'), {});
  assert.deepEqual(totals, [0]);
});

test('getCreateFieldMeta is undefined for a missing issue type or a failed read, uncached, and rethrows 429', async () => {
  const jira = client();
  let calls = 0;
  (jira as any).client = { get: async () => { calls++; return { data: { issueTypes: [{ id: '1', name: 'Bug' }], isLast: true } }; } };
  assert.equal(await jira.getCreateFieldMeta('P', 'Incident'), undefined);
  assert.equal(await jira.getCreateFieldMeta('P', 'Incident'), undefined);
  assert.equal(calls, 2, 'a missing issue type is not cached');

  (jira as any).client = { get: async () => ({ data: { issueTypes: [{ name: 'No id' }], isLast: true } }) };
  assert.equal(await jira.getCreateFieldMeta('P', 'No id'), undefined);

  for (const status of [403, 404, 500]) {
    (jira as any).client = { get: async () => { throw { response: { status } }; } };
    assert.equal(await jira.getCreateFieldMeta('P', 'Bug'), undefined, `HTTP ${status}`);
  }
  (jira as any).client = { get: async () => { throw new Error('socket hang up'); } };
  assert.equal(await jira.getCreateFieldMeta('P', 'Bug'), undefined);

  // The issue type list loads, the create screen of the type fails.
  (jira as any).client = {
    get: async (url: string) => {
      if (url.endsWith('/issuetypes')) return { data: { issueTypes: [{ id: '1', name: 'Bug' }], isLast: true } };
      throw { response: { status: 500 } };
    }
  };
  assert.equal(await jira.getCreateFieldMeta('P', 'Bug'), undefined);

  const limited = { response: { status: 429, headers: { 'retry-after': '30' } } };
  (jira as any).client = { get: async () => { throw limited; } };
  await assert.rejects(jira.getCreateFieldMeta('P', 'Bug'), (error: any) => error === limited);
  (jira as any).client = {
    get: async (url: string) => {
      if (url.endsWith('/issuetypes')) return { data: { issueTypes: [{ id: '1', name: 'Bug' }], isLast: true } };
      throw limited;
    }
  };
  await assert.rejects(jira.getCreateFieldMeta('P', 'Bug'), (error: any) => error === limited);
});

test('getEditMeta rethrows a rate limit (429) but still returns {} for other failures', async () => {
  const jira = client();
  const limited = { response: { status: 429, headers: { 'retry-after': '12' } } };
  (jira as any).client = { get: async () => { throw limited; } };
  await assert.rejects(jira.getEditMeta('P-1'), (error: any) => error === limited);
  assert.equal((jira as any).editMetaCache.has('P-1'), false);

  for (const status of [403, 500]) {
    (jira as any).client = { get: async () => { throw { response: { status } }; } };
    assert.deepEqual(await jira.getEditMeta('P-1'), {}, `HTTP ${status}`);
  }
  (jira as any).client = { get: async () => ({ data: { fields: { customfield_1: { schema: { type: 'number' } } } } }) };
  assert.deepEqual(await jira.getEditMeta('P-1'), { customfield_1: { schema: { type: 'number' } } });
});
