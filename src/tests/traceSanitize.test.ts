import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { sanitizeTraceData, sanitizeTraceText } from '../services/trace/traceSanitize.js';

const require = createRequire(import.meta.url);

test('redacts the token of a Freshdesk inline image in HTML and keeps the &amp; separators and other parameters', () => {
  const html = '<p>See</p><img src="https://acme.freshdesk.com/inline/attachment?token=eyJhbGciOi.abc.def&amp;id=5" alt="x">';
  const out = sanitizeTraceText(html);
  assert.equal(out, '<p>See</p><img src="https://acme.freshdesk.com/inline/attachment?token=[redacted]&amp;id=5" alt="x">');
  assert.ok(!out.includes('eyJhbGciOi'));
  assert.equal(sanitizeTraceText('https://acme.freshdesk.com/inline/attachment?id=5&amp;token=eyJhbGciOi.abc.def'),
    'https://acme.freshdesk.com/inline/attachment?id=5&amp;token=[redacted]');
});

test('redacts S3 signature parameters and keeps the others', () => {
  const url = 'https://s3.amazonaws.com/bucket/file.png?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAEXAMPLE%2F20261220&X-Amz-Signature=deadbeefcafe&response-content-type=image%2Fpng';
  const out = sanitizeTraceText(`attachment_url: ${url}`);
  assert.equal(out, 'attachment_url: https://s3.amazonaws.com/bucket/file.png?X-Amz-Algorithm=[redacted]&X-Amz-Credential=[redacted]&X-Amz-Signature=[redacted]&response-content-type=image%2Fpng');
  assert.ok(!out.includes('AKIAEXAMPLE'));
  assert.ok(!out.includes('deadbeefcafe'));
});

test('redacts an Atlassian media token, credential parameters and the userinfo of a URL', () => {
  assert.equal(sanitizeTraceText('https://api.media.atlassian.com/file/abc/binary?client=x&token=eyJ0eXAi.secret&name=a.png'),
    'https://api.media.atlassian.com/file/abc/binary?client=x&token=[redacted]&name=a.png');
  assert.equal(sanitizeTraceText('GET https://user:pass@host.example/path?q=1 failed'), 'GET https://host.example/path?q=1 failed');
  assert.equal(sanitizeTraceText('https://user@host.example'), 'https://host.example');
  for (const name of ['sig', 'key', 'apikey', 'api_key', 'access_token', 'auth', 'Authorization', 'credential', 'credentials', 'x-api-key', 'jwt', 'Signature', 'Expires', 'Policy', 'Key-Pair-Id', 'X-Goog-Signature']) {
    assert.equal(sanitizeTraceText(`https://h.example/p?${name}=s3cr3t&page=2`), `https://h.example/p?${name}=[redacted]&page=2`, name);
  }
});

test('keeps query parameters used for debugging, redacts unparseable URLs too, and leaves sentence punctuation alone', () => {
  const jql = 'https://acme.atlassian.net/rest/api/3/search/jql?jql=project%20%3D%20NEF%20AND%20updated%20%3E%3D%20%222026-12-20%22&nextPageToken=abc&maxResults=50';
  assert.equal(sanitizeTraceText(jql), jql);
  const fresh = 'https://acme.freshservice.com/api/v2/tickets?updated_since=2026-12-20T00:00:00Z&page=2&per_page=100&projectKeys=NEF';
  assert.equal(sanitizeTraceText(fresh), fresh);
  assert.equal(sanitizeTraceText('http://[bad/x?token=abc'), 'http://[bad/x?token=[redacted]');
  assert.equal(sanitizeTraceText('see https://h.example/x?token=abc.'), 'see https://h.example/x?token=[redacted].');
  assert.equal(sanitizeTraceText('(https://h.example/x?token=abc)'), '(https://h.example/x?token=[redacted])');
  assert.equal(sanitizeTraceText('https://h.example/x?token=&a=1'), 'https://h.example/x?token=&a=1');
  assert.equal(sanitizeTraceText('HTTPS://H.EXAMPLE/x?Token=abc#frag'), 'HTTPS://H.EXAMPLE/x?Token=[redacted]#frag');
});

test('redacts Bearer and Basic tokens but keeps prose and markers', () => {
  assert.equal(sanitizeTraceText('Authorization: Basic dXNlckBleGFtcGxlLmNvbTp0b2tlbg=='), 'Authorization: Basic [redacted]');
  assert.equal(sanitizeTraceText('bearer eyJhbGciOiJIUzI1NiJ9.e30.abc'), 'bearer [redacted]');
  assert.equal(sanitizeTraceText('Basic information about the ticket'), 'Basic information about the ticket');
  assert.equal(sanitizeTraceText('Bearer short'), 'Bearer short');
  const markers = 'Reply by Jane Doe <jane@example.com> [###jira-sync-hub:NEF-1] syncintent0123456789abcdef0123456789abcdef';
  assert.equal(sanitizeTraceText(markers), markers);
});

test('sanitizeTraceText never throws', () => {
  assert.equal(sanitizeTraceText(42 as unknown as string), '42');
  const hostile = { toString() { throw new Error('boom'); } };
  assert.equal(sanitizeTraceText(hostile as unknown as string), '[unsanitizable text]');
});

test('redacts credential keys exactly and case-insensitively at any depth', () => {
  const out = sanitizeTraceData({
    headers: { Authorization: 'Basic abcdefghijklmnopqrstuvwxyz', 'Content-Type': 'application/json', Cookie: 'sid=1', 'X-API-Key': 'k' },
    nextPageToken: 'x',
    token: 'x',
    apiToken: 'secret-token',
    nested: [{ password: 'p', passwd: 'p', client_secret: 'c', refresh_token: 'r', access_token: 'a', signingSecret: 's', webhookUrl: 'https://hooks.example/abc', 'proxy-authorization': 'p', 'set-cookie': ['a'], secret: { deep: 1 }, api_key: 'k', apikey: 'k', API_TOKEN: 't' }],
    tokenCount: 3,
    missing: null
  });
  assert.deepEqual(out, {
    headers: { Authorization: '[redacted]', 'Content-Type': 'application/json', Cookie: '[redacted]', 'X-API-Key': '[redacted]' },
    nextPageToken: 'x',
    token: '[redacted]',
    apiToken: '[redacted]',
    nested: [{ password: '[redacted]', passwd: '[redacted]', client_secret: '[redacted]', refresh_token: '[redacted]', access_token: '[redacted]', signingSecret: '[redacted]', webhookUrl: '[redacted]', 'proxy-authorization': '[redacted]', 'set-cookie': '[redacted]', secret: '[redacted]', api_key: '[redacted]', apikey: '[redacted]', API_TOKEN: '[redacted]' }],
    tokenCount: 3,
    missing: null
  });
});

test('sanitizes every string value and caps long strings', () => {
  const out = sanitizeTraceData({ description: '<img src="https://a.freshdesk.com/inline/attachment?token=eyJ.x.y&amp;id=1">', list: ['Bearer abcdefghijklmnopqrstuvwx'] }) as Record<string, unknown>;
  assert.equal(out.description, '<img src="https://a.freshdesk.com/inline/attachment?token=[redacted]&amp;id=1">');
  assert.deepEqual(out.list, ['Bearer [redacted]']);
  assert.equal(sanitizeTraceData('a'.repeat(8192)), 'a'.repeat(8192));
  assert.equal(sanitizeTraceData('a'.repeat(9000)), `${'a'.repeat(8192)}…[+808 chars]`);
});

test('replaces binary data, multipart bodies and streams with placeholders', () => {
  const FormData = require('form-data') as new () => { append(name: string, value: unknown): void };
  const form = new FormData();
  form.append('file', Buffer.from('file contents'));
  const out = sanitizeTraceData({
    buffer: Buffer.from('secret file contents'),
    typed: new Uint16Array(4),
    arrayBuffer: new ArrayBuffer(10),
    view: new DataView(new ArrayBuffer(3)),
    form,
    stream: Readable.from(['x'])
  });
  assert.deepEqual(out, {
    buffer: '[binary 20 bytes]',
    typed: '[binary 8 bytes]',
    arrayBuffer: '[binary 10 bytes]',
    view: '[binary 3 bytes]',
    form: '[multipart]',
    stream: '[stream]'
  });
  assert.ok(!JSON.stringify(out).includes('file contents'));
});

test('converts dates, maps, sets and bigints; omits functions and symbols; names class instances', () => {
  class Widget { constructor(public secretValue = 'x') {} }
  const out = sanitizeTraceData({
    when: new Date('2026-12-20T10:00:00.000Z'),
    invalid: new Date('nope'),
    map: new Map<unknown, unknown>([['a', 1], ['token', 'x'], [2, 'two']]),
    set: new Set([1, 'b']),
    big: 12345678901234567890n,
    fn: () => 1,
    sym: Symbol('s'),
    list: [1, () => 2, 3],
    widget: new Widget(),
    regex: /x/,
    nullProto: Object.assign(Object.create(null) as object, { a: 1 }),
    [Symbol('key')]: 'hidden'
  });
  assert.deepEqual(out, {
    when: '2026-12-20T10:00:00.000Z',
    invalid: 'Invalid Date',
    map: { a: 1, token: '[redacted]', 2: 'two' },
    set: [1, 'b'],
    big: '12345678901234567890',
    list: [1, 3],
    widget: '[Widget]',
    regex: '[RegExp]',
    nullProto: { a: 1 }
  });
  assert.equal(sanitizeTraceData(() => 1), undefined);
});

test('marks circular references and copies shared ones', () => {
  const shared = { v: 1 };
  const root: Record<string, unknown> = { a: shared, b: shared };
  root.self = root;
  const list: unknown[] = [];
  list.push(list);
  assert.deepEqual(sanitizeTraceData(root), { a: { v: 1 }, b: { v: 1 }, self: '[circular]' });
  assert.deepEqual(sanitizeTraceData(list), ['[circular]']);
  assert.doesNotThrow(() => JSON.stringify(sanitizeTraceData(root)));
});

test('caps depth, array items and object keys', () => {
  let deep: Record<string, unknown> = { leaf: true };
  for (let i = 0; i < 40; i++) deep = { child: deep };
  let node = sanitizeTraceData(deep) as Record<string, unknown>;
  for (let depth = 0; depth < 32; depth++) node = node.child as Record<string, unknown>;
  assert.equal(node.child, '[depth]');

  const items = sanitizeTraceData(Array.from({ length: 250 }, (_, i) => i)) as unknown[];
  assert.equal(items.length, 101);
  assert.equal(items[99], 99);
  assert.equal(items[100], '…150 more items');
  const set = sanitizeTraceData(new Set(Array.from({ length: 101 }, (_, i) => i))) as unknown[];
  assert.equal(set[100], '…1 more items');

  const wide = Object.fromEntries(Array.from({ length: 205 }, (_, i) => [`k${i}`, i]));
  const keys = sanitizeTraceData(wide) as Record<string, unknown>;
  assert.equal(Object.keys(keys).length, 201);
  assert.equal(keys.k199, 199);
  assert.equal(keys.k200, undefined);
  assert.equal(keys._moreKeys, 5);
});

test('stops copying a very large input after its walk budget', () => {
  const big = Array.from({ length: 100 }, () => Array.from({ length: 100 }, () => 'x'.repeat(200)));
  const out = sanitizeTraceData(big) as unknown[];
  assert.equal(out.length, 100);
  assert.equal(out[99], '[truncated]');
  assert.ok(JSON.stringify(out).length < 1.1 * 1024 * 1024);
  assert.equal((out[0] as string[])[0], 'x'.repeat(200));
});

test('reduces an axios error to an allowlist without its config, request or headers', () => {
  const error = Object.assign(new Error('Request failed with status code 400'), {
    name: 'AxiosError',
    isAxiosError: true,
    code: 'ERR_BAD_REQUEST',
    config: { url: 'https://acme.atlassian.net/rest/api/3/issue', headers: { Authorization: 'Basic dXNlcjpwYXNzd29yZHRva2Vu' } },
    request: { _header: 'Authorization: Basic dXNlcjpwYXNzd29yZHRva2Vu' },
    response: { status: 400, headers: { 'set-cookie': 'x' }, data: { errors: { summary: 'Field required' }, token: 'leak' }, config: {} }
  });
  const out = sanitizeTraceData({ failure: error }) as { failure: Record<string, unknown> };
  assert.deepEqual(out.failure, {
    name: 'AxiosError',
    message: 'Request failed with status code 400',
    code: 'ERR_BAD_REQUEST',
    response: { status: 400, data: { errors: { summary: 'Field required' }, token: '[redacted]' } }
  });
  const json = JSON.stringify(out);
  assert.ok(!json.includes('Authorization'));
  assert.ok(!json.includes('config'));
  assert.ok(!json.includes('dXNlcjpw'));

  const plain = sanitizeTraceData({ isAxiosError: true, message: 'Network Error', config: { headers: { Authorization: 'Basic abcdefghijklmnopqrstu' } } });
  assert.deepEqual(plain, { name: 'AxiosError', message: 'Network Error' });
});

test('keeps the sanitized stack of other errors, with code and status', () => {
  const error = Object.assign(new TypeError('bad https://h.example/x?token=abc'), { statusCode: 404, code: 'E_X', extra: 'dropped' });
  const out = sanitizeTraceData(error) as Record<string, unknown>;
  assert.equal(out.name, 'TypeError');
  assert.equal(out.message, 'bad https://h.example/x?token=[redacted]');
  assert.equal(out.code, 'E_X');
  assert.equal(out.status, 404);
  assert.equal(typeof out.stack, 'string');
  assert.ok(!(out.stack as string).includes('token=abc'));
  assert.equal(out.extra, undefined);
  const long = new Error('x');
  long.stack = 's'.repeat(5000);
  assert.equal((sanitizeTraceData(long) as Record<string, unknown>).stack, `${'s'.repeat(4096)}…[+904 chars]`);
});

test('sanitizeTraceData never throws on hostile values', () => {
  const throwing = { get boom() { throw new Error('getter'); } };
  assert.deepEqual(sanitizeTraceData(throwing), '[unreadable]');
  const proxy = new Proxy({}, { getPrototypeOf() { throw new Error('trap'); } });
  assert.deepEqual(sanitizeTraceData({ proxy }), { proxy: '[unreadable]' });
});

test('sanitizeTraceText stays linear on adversarial input', () => {
  const started = Date.now();
  sanitizeTraceText(`${'Bearer '.repeat(100_000)}${' '.repeat(200_000)}https://${'a'.repeat(200_000)}${'.'.repeat(100_000)}`);
  sanitizeTraceText(`https://h.example/?${'&amp;'.repeat(100_000)}token=x`);
  assert.ok(Date.now() - started < 2000);
});

test('redacts signed parameters wherever they appear, also when the URL does not parse', () => {
  const cases: Array<[string, string]> = [
    ['[https://acme.example](https://eu.freshservice.com/inline/attachment?token=eyJabc)', '[https://acme.example](https://eu.freshservice.com/inline/attachment?token=[redacted])'],
    ['[https://acme.example|https://x.atlassian.net/f?token=eyJabc]', '[https://acme.example|https://x.atlassian.net/f?token=[redacted]]'],
    ['//host.example/x?token=abc123', '//host.example/x?token=[redacted]'],
    ['<img src="/inline/attachment?token=abc123">', '<img src="/inline/attachment?token=[redacted]">'],
    ['https://h.example/x?a=1&#38;token=abc123', 'https://h.example/x?a=1&#38;token=[redacted]'],
    ['https://h.example/#/x?token=abc123', 'https://h.example/#/x?token=[redacted]'],
    ['https://h.example/x?token[]=abc&token%5B%5D=def', 'https://h.example/x?token[]=[redacted]&token%5B%5D=[redacted]'],
    ['{"u":"https://h.example/x?a=1\\u0026token=abc123"}', '{"u":"https://h.example/x?a=1\\u0026token=[redacted]"}'],
    ['https://h.example/x?client_secret=a&password=b&q=1', 'https://h.example/x?client_secret=[redacted]&password=[redacted]&q=1']
  ];
  for (const [input, expected] of cases) assert.equal(sanitizeTraceText(input), expected, input);
});

test('credential names match in camelCase, snake_case and kebab-case, as keys and as parameters', () => {
  const out = sanitizeTraceData({
    clientSecret: 'a1', client_secret: 'a2', 'client-secret': 'a3', accessToken: 'b1', refreshToken: 'b2', idToken: 'b3',
    signing_secret: 'c1', webhook_url: 'c2', 'api-key': 'c3', 'api-token': 'c4', apiToken: 'c5', 'X-Api-Key': 'c6', privateKey: 'c7',
    nextPageToken: 'keep-1', key: 'NEF-1', tokenCount: 3
  }) as Record<string, unknown>;
  for (const name of ['clientSecret', 'client_secret', 'client-secret', 'accessToken', 'refreshToken', 'idToken', 'signing_secret', 'webhook_url', 'api-key', 'api-token', 'apiToken', 'X-Api-Key', 'privateKey']) {
    assert.equal(out[name], '[redacted]', name);
  }
  assert.equal(out.nextPageToken, 'keep-1');
  assert.equal(out.key, 'NEF-1', 'a Jira issue key in a body is not a credential');
  assert.equal(out.tokenCount, 3);
  assert.equal(sanitizeTraceText('https://h.example/cb?clientSecret=s1&accessToken=s2&api-key=s3&nextPageToken=n1'),
    'https://h.example/cb?clientSecret=[redacted]&accessToken=[redacted]&api-key=[redacted]&nextPageToken=n1');
});
