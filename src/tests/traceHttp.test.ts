import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import axios, { AxiosError, type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios';
import { JiraClient } from '../services/jira/jiraClient.js';
import { FreshClient } from '../services/freshservice/freshClient.js';
import { RateLimitPause } from '../services/queue/rateLimitPause.js';
import { classifySyncError } from '../services/queue/errorClassifier.js';
import { downloadAttachment } from '../services/http/attachmentDownloader.js';
import { runTraced, type FinishedTrace, type TraceSession, type TraceSink } from '../services/trace/traceContext.js';
import type { TraceLine } from '../types/index.js';

const JIRA_TOKEN = 'jira-api-token-value-1234567890';
const JIRA_AUTH = `Basic ${Buffer.from(`bot@example.com:${JIRA_TOKEN}`).toString('base64')}`;
const FRESH_KEY = 'fresh-api-key-value-1234567890';
const FRESH_AUTH = `Basic ${Buffer.from(`${FRESH_KEY}:X`).toString('base64')}`;

type Reply = { status?: number; data?: unknown; headers?: Record<string, string> };
type Seen = { method: string; url: string; authorization: unknown; data: unknown };

/** An axios adapter answering from `reply`, with axios' own status validation (a custom adapter must settle itself). */
function adapter(reply: (config: InternalAxiosRequestConfig) => Reply, seen: Seen[] = []): AxiosAdapter {
  return async config => {
    seen.push({ method: String(config.method).toUpperCase(), url: String(config.url), authorization: config.headers?.Authorization, data: config.data });
    const { status = 200, data = {}, headers = {} } = reply(config);
    const response = { data, status, statusText: String(status), headers, config, request: {} };
    if (!config.validateStatus || config.validateStatus(status)) return response;
    throw new AxiosError(`Request failed with status code ${status}`, AxiosError.ERR_BAD_RESPONSE, config, {}, response);
  };
}

function jiraClient(reply: (config: InternalAxiosRequestConfig) => Reply, options: { cloudId?: string; rateLimit?: ConstructorParameters<typeof JiraClient>[1] } = {}) {
  const jira = new JiraClient({ baseUrl: 'https://acme.atlassian.net', email: 'bot@example.com', apiToken: JIRA_TOKEN, cloudId: options.cloudId }, options.rateLimit);
  const seen: Seen[] = [];
  (jira as any).client.defaults.adapter = adapter(reply, seen);
  return { jira, http: (jira as any).client as import('axios').AxiosInstance, seen };
}

function freshClient(reply: (config: InternalAxiosRequestConfig) => Reply, config: { serviceAgentId?: number } = {}, rateLimit?: ConstructorParameters<typeof FreshClient>[1]) {
  const fresh = new FreshClient({ platform: 'freshservice', domain: 'acme.freshservice.com', apiKey: FRESH_KEY, ...config }, rateLimit);
  const seen: Seen[] = [];
  (fresh as any).client.defaults.adapter = adapter(reply, seen);
  return { fresh, http: (fresh as any).client as import('axios').AxiosInstance, seen };
}

/** Runs `fn` in a trace session and returns its result (or error) and the stored trace. */
async function traced<T>(fn: (session: TraceSession) => Promise<T>): Promise<{ result?: T; error?: unknown; trace: FinishedTrace; lines: TraceLine[] }> {
  const written: FinishedTrace[] = [];
  const sink: TraceSink = { write: trace => { written.push(trace); } };
  let result: T | undefined;
  let error: unknown;
  try {
    result = await runTraced(sink, { kind: 'RUN', runId: 'run-1' }, session => fn(session!));
  } catch (err) {
    error = err;
  }
  assert.equal(written.length, 1);
  return { result, error, trace: written[0], lines: JSON.parse(written[0].body) as TraceLine[] };
}

function line(lines: TraceLine[], prefix: string): TraceLine {
  const found = lines.find(l => l.msg.startsWith(prefix));
  assert.ok(found, `no line starting with "${prefix}" in:\n${lines.map(l => l.msg).join('\n')}`);
  return found;
}

function interceptorCount(manager: unknown): number {
  return ((manager as { handlers: unknown[] }).handlers ?? []).filter(Boolean).length;
}

test('a traced POST logs the request line with its sanitized body and the response body, never the credentials or the base URL', async () => {
  const { http, seen } = jiraClient(() => ({ status: 201, data: { id: '10001', key: 'NEF-1' } }), { cloudId: 'cloud-1234-abcd' });
  const { lines, trace } = await traced(() => http.post('/rest/api/3/issue', { fields: { summary: 'Printer is down' }, password: 'hunter2-secret' }));
  const request = line(lines, 'HTTP jira → POST /rest/api/3/issue');
  assert.equal(request.level, 'DEBUG');
  assert.deepEqual((request.data as any).body.fields, { summary: 'Printer is down' });
  const response = line(lines, 'HTTP jira ← 201 POST /rest/api/3/issue in ');
  assert.match(response.msg, /in \d+ ms$/);
  assert.deepEqual((response.data as any).body, { id: '10001', key: 'NEF-1' });
  // The request itself is unchanged: the credential is sent, the body is the JSON axios built.
  assert.equal(seen[0].authorization, JIRA_AUTH);
  assert.equal(seen[0].data, JSON.stringify({ fields: { summary: 'Printer is down' }, password: 'hunter2-secret' }));
  assert.ok(!trace.body.includes('hunter2-secret'), 'a credential key of the body is redacted');
  for (const secret of [JIRA_TOKEN, JIRA_AUTH, JIRA_AUTH.slice(6), 'cloud-1234-abcd', 'api.atlassian.com']) {
    assert.ok(!trace.body.includes(secret), `the trace holds ${secret}`);
  }
});

test('a GET is summarized by its size only, and its query is part of the path', async () => {
  const { http } = jiraClient(() => ({ data: { fields: { description: 'Private description text' } }, headers: { 'content-length': '512' } }));
  const { lines, trace } = await traced(() => http.get('/rest/api/3/issue/NEF-1', { params: { fields: 'summary,description', expand: undefined } }));
  const request = line(lines, 'HTTP jira → GET /rest/api/3/issue/NEF-1?fields=summary%2Cdescription');
  assert.equal(request.data, undefined, 'parameters are only in the (redacted) path');
  const response = line(lines, 'HTTP jira ← 200 GET /rest/api/3/issue/NEF-1?fields=summary%2Cdescription in ');
  assert.deepEqual(response.data, { size: 512 });
  assert.ok(!trace.body.includes('Private description text'));
});

test('a signed query parameter of a path is redacted', async () => {
  const { http } = jiraClient(() => ({ data: {} }));
  const { trace } = await traced(() => http.get('/rest/api/3/thing', { params: { token: 'signed-value-123', page: 2 } }));
  assert.ok(!trace.body.includes('signed-value-123'));
  assert.match(trace.body, /page=2/);
});

test('a Jira search POST is summarized by its count and issue keys, and is not a remote write', async () => {
  const issues = Array.from({ length: 120 }, (_, i) => ({ id: String(10000 + i), key: `NEF-${i + 1}`, fields: { summary: `Summary text ${i}` } }));
  const { jira } = jiraClient(() => ({ data: { issues, isLast: true }, headers: { 'content-length': '9000' } }));
  const { lines, trace } = await traced(async session => {
    const page = await jira.searchIssues('project = NEF', 0, 50, ['summary'], undefined, false);
    session.hint('NO_CHANGE');
    return page;
  });
  // A read changed nothing: the DEBUG lines of a NO_CHANGE execution are omitted.
  assert.equal(trace.outcome, 'NO_CHANGE');
  assert.ok(!lines.some(l => l.level === 'DEBUG'));
  const { lines: kept } = await traced(() => jira.searchIssues('project = NEF', 0, 50, ['summary'], undefined, false));
  const request = line(kept, 'HTTP jira → POST /rest/api/3/search/jql');
  assert.equal((request.data as any).body.jql, 'project = NEF');
  const response = line(kept, 'HTTP jira ← 200 POST /rest/api/3/search/jql in ');
  assert.equal((response.data as any).count, 120);
  assert.equal((response.data as any).size, 9000);
  assert.equal((response.data as any).keys.length, 100);
  assert.equal((response.data as any).keys[0], 'NEF-1');
  assert.equal((response.data as any).body, undefined);
  assert.ok(!JSON.stringify(response).includes('Summary text'));
});

test('a successful write keeps the DEBUG lines of a NO_CHANGE execution', async () => {
  const { http } = jiraClient(() => ({ status: 204, data: '' }));
  const { trace, lines } = await traced(async session => {
    await http.put('/rest/api/3/issue/NEF-1', { fields: { summary: 'x' } });
    session.hint('NO_CHANGE');
  });
  assert.equal(trace.outcome, 'NO_CHANGE');
  line(lines, 'HTTP jira → PUT /rest/api/3/issue/NEF-1');
  line(lines, 'HTTP jira ← 204 PUT /rest/api/3/issue/NEF-1 in ');
});

test('a failed request is a WARN line with the request and response bodies, and the same error object is rejected', async () => {
  let thrown: unknown;
  const { http } = freshClient(() => ({ status: 400, data: { description: 'Validation failed', errors: [{ field: 'group_id', code: 'invalid_value' }] } }));
  (http.defaults as any).adapter = (async (config: InternalAxiosRequestConfig) => {
    const response = { data: { description: 'Validation failed', errors: [{ field: 'group_id', code: 'invalid_value' }] }, status: 400, statusText: '400', headers: {}, config, request: {} };
    thrown = new AxiosError('Request failed with status code 400', AxiosError.ERR_BAD_REQUEST, config, {}, response);
    throw thrown;
  }) as AxiosAdapter;
  const { error, lines } = await traced(() => http.post('/api/v2/tickets', { subject: 'Broken', group_id: 'x', api_key: 'leaked-key' }));
  assert.ok(error && error === thrown, 'the error the adapter threw is rejected unchanged');
  assert.equal((error as AxiosError).response?.status, 400);
  const warn = line(lines, 'HTTP fresh ✗ 400 POST /api/v2/tickets in ');
  assert.equal(warn.level, 'WARN');
  assert.equal((warn.data as any).requestBody.subject, 'Broken');
  assert.notEqual((warn.data as any).requestBody.api_key, 'leaked-key');
  assert.deepEqual((warn.data as any).responseBody.errors, [{ field: 'group_id', code: 'invalid_value' }]);
});

test('a transport failure is a WARN line with its code', async () => {
  const { http } = jiraClient(() => ({}));
  (http.defaults as any).adapter = (async (config: InternalAxiosRequestConfig) => {
    throw new AxiosError('timeout of 30000ms exceeded', 'ECONNABORTED', config, {});
  }) as AxiosAdapter;
  const { error, lines } = await traced(() => http.get('/rest/api/3/myself'));
  assert.equal((error as AxiosError).code, 'ECONNABORTED');
  line(lines, 'HTTP jira ✗ ECONNABORTED GET /rest/api/3/myself in ');
});

test('a 429 shows the allowlisted rate-limit headers, tags the error with the connection and stays a rate limit', async () => {
  const limits = new RateLimitPause();
  const { jira } = jiraClient(() => ({ status: 429, data: { errorMessages: ['Rate limit'] }, headers: { 'retry-after': '17', 'x-ratelimit-reset': '2026-12-20T10:00:00Z', 'set-cookie': 'sid=abc' } }),
    { rateLimit: { connectionId: 'conn-jira', rateLimits: limits } });
  const { error, lines, trace } = await traced(() => jira.getIssue('NEF-1'));
  assert.equal((error as { connectionId?: string }).connectionId, 'conn-jira');
  assert.equal(classifySyncError(error).category, 'RATE_LIMIT');
  const warn = line(lines, 'HTTP jira ✗ 429 GET /rest/api/3/issue/NEF-1');
  assert.deepEqual((warn.data as any).rateLimitHeaders, { 'retry-after': '17', 'x-ratelimit-reset': '2026-12-20T10:00:00Z' });
  assert.ok(!trace.body.includes('sid=abc'));
});

test('a paced request reports its pacing wait and rate-limit headers, and the coordinator still observes the response', async () => {
  const observed: unknown[] = [];
  const rateLimits = {
    now: () => Date.now(),
    pace: () => new Promise<void>(resolve => setTimeout(resolve, 30)),
    observe: (connectionId: string, provider: string, _headers: unknown, _now: unknown, sentAt?: number) => { observed.push({ connectionId, provider, sentAt: typeof sentAt }); }
  } as unknown as RateLimitPause;
  const { fresh } = freshClient(() => ({ data: { ticket: { id: 7 } }, headers: { 'x-ratelimit-remaining': '3', 'x-ratelimit-total': '100', location: 'https://elsewhere.example/x' } }),
    {}, { connectionId: 'conn-fresh', rateLimits });
  const { lines } = await traced(() => fresh.getTicket(7));
  assert.deepEqual(observed, [{ connectionId: 'conn-fresh', provider: 'fresh', sentAt: 'number' }]);
  const response = line(lines, 'HTTP fresh ← 200 GET /api/v2/tickets/7');
  const paced = /, paced (\d+) ms$/.exec(response.msg);
  assert.ok(paced && Number(paced[1]) >= 20, response.msg);
  assert.deepEqual((response.data as any).rateLimitHeaders, { 'x-ratelimit-remaining': '3', 'x-ratelimit-total': '100' });
});

test('an unpaced request reports no pacing and no rate-limit headers', async () => {
  const { http } = freshClient(() => ({ data: {}, headers: { 'x-ratelimit-remaining': '3', 'content-length': '2' } }));
  const { lines } = await traced(() => http.get('/api/v2/agents/me'));
  const response = line(lines, 'HTTP fresh ← 200 GET /api/v2/agents/me in ');
  assert.doesNotMatch(response.msg, /paced/);
  assert.deepEqual(response.data, { size: 2 });
});

test('the attachment media id lookup never reads the stream or logs the signed Location', async () => {
  let read = false;
  let destroyed = false;
  const location = 'https://api.media.atlassian.com/file/0f8c2c1e-1111-4222-8333-944455556666/binary?token=signed-media-token';
  const { jira } = jiraClient(() => {
    const stream = new Readable({ read() { read = true; this.push(null); } });
    stream.on('close', () => { destroyed = true; });
    return { status: 303, data: stream, headers: { location, 'content-length': '0' } };
  });
  const { result, lines, trace } = await traced(() => jira.getAttachmentMediaId('42'));
  assert.equal(result, '0f8c2c1e-1111-4222-8333-944455556666');
  assert.equal(read, false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(destroyed, true, 'the client still destroys the stream unread');
  line(lines, 'HTTP jira ← 303 GET /rest/api/3/attachment/content/42?redirect=true in ');
  line(lines, 'Jira attachment 42 media id lookup: HTTP 303, a media id came back');
  assert.ok(!trace.body.includes('media.atlassian.com'));
  assert.ok(!trace.body.includes('signed-media-token'));
});

test('a multipart upload is logged as [multipart] with file names and sizes, never the file contents', async () => {
  const { fresh, seen } = freshClient(() => ({ status: 201, data: { conversation: { id: 9, body: '<p>See attached</p>' } } }));
  const { lines, trace } = await traced(() => fresh.addNote(5, '<p>See attached</p>', true, [{ filename: 'log.txt', buffer: Buffer.from('FILE-CONTENT-SECRET') }]));
  const callSite = line(lines, 'Freshworks note on ticket 5 with attachments (multipart)');
  assert.deepEqual(callSite.data, { body: '<p>See attached</p>', private: true, files: [{ filename: 'log.txt', size: 19 }] });
  const request = line(lines, 'HTTP fresh → POST /api/v2/tickets/5/notes');
  assert.deepEqual(request.data, { body: '[multipart]' });
  line(lines, 'HTTP fresh ← 201 POST /api/v2/tickets/5/notes in ');
  assert.ok(!trace.body.includes('FILE-CONTENT-SECRET'));
  assert.equal(seen[0].authorization, FRESH_AUTH);

  const { jira } = jiraClient(() => ({ data: [{ id: '1' }] }));
  const upload = await traced(() => jira.addAttachment('NEF-1', 'shot.png', Buffer.from('PNG-BYTES')));
  assert.deepEqual(line(upload.lines, 'Jira attachment upload to NEF-1 (multipart)').data, { files: [{ filename: 'shot.png', size: 9 }] });
  assert.deepEqual(line(upload.lines, 'HTTP jira → POST /rest/api/3/issue/NEF-1/attachments').data, { body: '[multipart]' });
  assert.ok(!upload.trace.body.includes('PNG-BYTES'));
});

test('createTicket traces its requester source and its local refusals', async () => {
  const { fresh } = freshClient(() => ({ status: 201, data: { ticket: { id: 11 } } }), { serviceAgentId: 77 });
  const viaAgent = await traced(() => fresh.createTicket({ subject: 'S', description: 'D' }));
  assert.deepEqual(line(viaAgent.lines, 'Freshworks ticket requester: the connection service agent').data, { requester_id: 77 });
  const viaEmail = await traced(() => fresh.createTicket({ subject: 'S', description: 'D', email: 'user@example.com' }));
  assert.deepEqual(line(viaEmail.lines, 'Freshworks ticket requester: the mapped email').data, { email: 'user@example.com' });

  const { fresh: noAgent, seen } = freshClient(() => ({ status: 201, data: {} }));
  const refused = await traced(() => noAgent.createTicket({ subject: 'S', description: 'D' }));
  assert.match(String((refused.error as Error).message), /service agent ID is not configured/);
  const error = line(refused.lines, 'Freshworks ticket create refused locally: no requester is mapped');
  assert.equal(error.level, 'ERROR');
  assert.deepEqual(error.data, { serviceAgentId: null });

  const conflict = await traced(() => noAgent.createTicket({ subject: 'S', description: 'D', ticketType: 'Incident', standardFields: { type: 'Service Request' } }));
  assert.deepEqual(line(conflict.lines, 'Freshworks ticket create refused locally: the mapped type conflicts').data, { ticketType: 'Incident', type: 'Service Request' });
  assert.equal(seen.length, 0, 'local refusals send nothing');
});

test('outside a trace session nothing is traced and requests behave the same', async () => {
  const { jira, http, seen } = jiraClient(config => config.url === '/fail' ? { status: 500, data: { x: 1 } } : { status: 201, data: { key: 'NEF-2' } });
  const created = await http.post('/rest/api/3/issue', { fields: {} });
  assert.deepEqual(created.data, { key: 'NEF-2' });
  await assert.rejects(http.get('/fail'), (err: AxiosError) => err.response?.status === 500 && (err as { connectionId?: string }).connectionId === undefined);
  // Without a sink the root runs the work untraced.
  assert.deepEqual(await runTraced(undefined, { kind: 'RUN' }, async () => (await http.post('/rest/api/3/issue', {})).data), { key: 'NEF-2' });
  assert.equal(seen.length, 3);
  // An unpaced client dispatches synchronously, as it did with no interceptor at all.
  const before = seen.length;
  const pending = jira.getIssue('NEF-2');
  assert.equal(seen.length, before + 1, 'the adapter ran in the same tick');
  await pending;
});

test('the provider clients install one request interceptor and one response pair on their own instance, never on the global axios', () => {
  const limits = new RateLimitPause();
  const clients = [
    new JiraClient({ baseUrl: 'https://acme.atlassian.net', email: 'a@example.com', apiToken: 't' }),
    new JiraClient({ baseUrl: 'https://acme.atlassian.net', email: 'a@example.com', apiToken: 't' }, { connectionId: 'j', rateLimits: limits }),
    new FreshClient({ platform: 'freshservice', domain: 'acme.freshservice.com', apiKey: 'k' }),
    new FreshClient({ platform: 'freshdesk', domain: 'acme.freshdesk.com', apiKey: 'k' }, { connectionId: 'f', rateLimits: limits })
  ];
  for (const client of clients) {
    const instance = (client as any).client as import('axios').AxiosInstance;
    assert.equal(interceptorCount(instance.interceptors.request), 1);
    assert.equal(interceptorCount(instance.interceptors.response), 1);
  }
  assert.equal(interceptorCount(axios.interceptors.request), 0);
  assert.equal(interceptorCount(axios.interceptors.response), 0);
  assert.equal(interceptorCount(axios.create().interceptors.request), 0);
});

const download = { baseUrl: 'https://tenant.freshservice.com', provider: 'fresh' as const, freshPlatform: 'freshservice' as const, authorization: FRESH_AUTH };

test('a traced download records the host, size, content type and hops, never the URL, the Location or the credential', async () => {
  const responses = [
    { status: 302, location: 'https://eucattachment.freshservice.com/file?token=signed-download-token' },
    { status: 200, contentType: 'image/png', body: Buffer.from('IMAGE-BYTES') }
  ];
  const dependencies = {
    resolve: async () => [{ address: '8.8.8.8', family: 4 as const }],
    request: async () => { const next = responses.shift(); if (!next) throw new Error('unexpected'); return { body: Buffer.alloc(0), ...next }; }
  };
  const { result, lines, trace } = await traced(() => downloadAttachment({ ...download, url: '/api/v2/attachments/12', dependencies }));
  assert.equal(result?.toString(), 'IMAGE-BYTES');
  assert.equal(line(lines, 'Attachment download (fresh) from tenant.freshservice.com').level, 'DEBUG');
  const done = line(lines, 'Attachment downloaded (fresh): 11 bytes');
  assert.equal(done.level, 'INFO');
  assert.deepEqual(done.data, { bytes: 11, contentType: 'image/png', redirects: 1, finalHost: 'eucattachment.freshservice.com' });
  for (const secret of ['signed-download-token', '/api/v2/attachments/12', 'IMAGE-BYTES', FRESH_KEY, FRESH_AUTH]) assert.ok(!trace.body.includes(secret), secret);
});

test('a failed download is a WARN line with its classified reason', async () => {
  const tooLarge = {
    resolve: async () => [{ address: '8.8.8.8', family: 4 as const }],
    request: async (): Promise<never> => { throw new Error('Attachment exceeds size limit (25 MB)'); }
  };
  const big = await traced(() => downloadAttachment({ ...download, url: '/api/v2/attachments/12', dependencies: tooLarge }));
  assert.match(String((big.error as Error).message), /size limit/);
  const warn = line(big.lines, 'Attachment download failed (fresh): TOO_LARGE');
  assert.equal(warn.level, 'WARN');
  assert.equal((warn.data as any).reason, 'TOO_LARGE');

  const rejected = await traced(() => downloadAttachment({ ...download, url: 'https://evil.example/file?sig=abc', dependencies: tooLarge }));
  assert.equal((rejected.error as Error).message, 'Attachment host rejected');
  line(rejected.lines, 'Attachment download failed (fresh): POLICY_REJECTED');
  assert.ok(!rejected.trace.body.includes('sig=abc'));
});

test('an absolute or unusual request URL has its credential parameters redacted too (fail closed)', async () => {
  const { http } = jiraClient(() => ({ data: {} }));
  const { trace } = await traced(async () => {
    await http.get('https://media.example.invalid/file?token=abs-secret-1&id=7');
    await http.get('relative/path?accessToken=rel-secret-2');
  });
  assert.ok(!trace.body.includes('abs-secret-1') && !trace.body.includes('rel-secret-2'), trace.body);
  assert.match(trace.body, /id=7/);
});
