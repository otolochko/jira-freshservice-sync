import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { sanitizeTraceData, sanitizeTraceText, sanitizeTraceValue } from '../services/trace/traceSanitize.js';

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
  assert.equal(out, 'attachment_url: https://s3.amazonaws.com/bucket/file.png?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=[redacted]&X-Amz-Signature=[redacted]&response-content-type=image%2Fpng');
  assert.ok(!out.includes('AKIAEXAMPLE'));
  assert.ok(!out.includes('deadbeefcafe'));
});

test('redacts an Atlassian media token, credential parameters and the userinfo of a URL', () => {
  assert.equal(sanitizeTraceText('https://api.media.atlassian.com/file/abc/binary?client=x&token=eyJ0eXAi.secret&name=a.png'),
    'https://api.media.atlassian.com/file/abc/binary?client=x&token=[redacted]&name=a.png');
  assert.equal(sanitizeTraceText('GET https://user:pass@host.example/path?q=1 failed'), 'GET https://host.example/path?q=1 failed');
  assert.equal(sanitizeTraceText('https://user@host.example'), 'https://host.example');
  for (const name of ['sig', 'apikey', 'api_key', 'access_token', 'auth', 'Authorization', 'credential', 'credentials', 'x-api-key', 'jwt', 'Signature', 'Policy', 'Key-Pair-Id', 'X-Goog-Signature']) {
    assert.equal(sanitizeTraceText(`https://h.example/p?${name}=s3cr3t&page=2`), `https://h.example/p?${name}=[redacted]&page=2`, name);
  }
  // `key` is an issue or property key in Jira URLs: only a long value is taken for an API key.
  assert.equal(sanitizeTraceText('https://h.example/p?key=NEF-1&page=2'), 'https://h.example/p?key=NEF-1&page=2');
  assert.equal(sanitizeTraceText('https://h.example/p?key=AIzaSyD-abcdefghijklmnopq&page=2'), 'https://h.example/p?key=[redacted]&page=2');
  // Signing metadata grants nothing and tells whether a link expired.
  assert.equal(sanitizeTraceText('https://h.example/p?Expires=1767225600&X-Amz-Date=20261220T100000Z&X-Amz-Expires=300'),
    'https://h.example/p?Expires=1767225600&X-Amz-Date=20261220T100000Z&X-Amz-Expires=300');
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
  const out = sanitizeTraceData({ description: '<img src="https://a.freshdesk.com/inline/attachment?token=eyJ.x.y&amp;id=1">', list: ['Bearer abcdefghijklmnopqrstuvwx1234'] }) as Record<string, unknown>;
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

test('a parameter nested in another value, after a semicolon or URL-encoded is redacted on its own', () => {
  const cases: Array<[string, string]> = [
    ['https://site.test/?return=https://cdn.test/img?token=EXAMPLE123', 'https://site.test/?return=https://cdn.test/img?token=[redacted]'],
    ['https://site.test/?id=123;token=EXAMPLE123', 'https://site.test/?id=123;token=[redacted]'],
    ['https://site.test/?return=https%3A%2F%2Fcdn.test%2Fimg%3Fa%3D1%26token%3DEXAMPLE123', 'https://site.test/?return=https%3A%2F%2Fcdn.test%2Fimg%3Fa%3D1%26token%3D[redacted]'],
    ['https://site.test/?next=%2Fx%3Ftoken%3DEXAMPLE123&page=2', 'https://site.test/?next=%2Fx%3Ftoken%3D[redacted]&page=2']
  ];
  for (const [input, expected] of cases) assert.equal(sanitizeTraceText(input), expected, input);
  // An encoded '=' inside a kept value does not start a parameter.
  const jql = 'https://h.example/x?jql=project%3DNEF%20AND%20key%3DNEF-1&nextPageToken=abc';
  assert.equal(sanitizeTraceText(jql), jql);
});

test('an Authorization credential is redacted whatever its length; short Bearer/Basic prose stays', () => {
  for (const [input, expected] of [
    ['Authorization: Basic dXNlcjpwYXNz', 'Authorization: Basic [redacted]'],
    ['authorization=Bearer abc', 'authorization=Bearer [redacted]'],
    ['Proxy-Authorization: Basic Zm9vOmJhcg==', 'Proxy-Authorization: Basic [redacted]'],
    ['"Authorization":"Basic dXNlcjpwYXNz"', '"Authorization":"[redacted]"'],
    ['the token was Basic dXNlcjpwYXNz here', 'the token was Basic [redacted] here'],
    ['Basic information about Bearer tokens', 'Basic information about Bearer tokens'],
    ['Basic Information', 'Basic Information']
  ]) assert.equal(sanitizeTraceText(input), expected, input);
});

test('credential names in JSON text lose their values; other pairs stay', () => {
  const json = '{"name":"Rule","webhookUrl":"https://hooks.example/abc","clientSecret":"s1","token":"t-1","nextPageToken":"n","key":"NEF-1"}';
  assert.equal(sanitizeTraceText(json), '{"name":"Rule","webhookUrl":"[redacted]","clientSecret":"[redacted]","token":"[redacted]","nextPageToken":"n","key":"NEF-1"}');
});

test('sanitizing is idempotent, and a JSON value keeps its shape (the store sanitizes stored lines on the way out)', () => {
  const pieces = ['Authorization: Basic dXNlcjpwYXNz"x', 'https://h/x?token=a"b', 'Bearer abcdefgh1234567\\', '"token":"v"', 'https://u:p@h/x?sig=1;key=2',
    '?a=1%26token%3Dz"', '\\u0026token=q', 'x"y', 'Basic Zm9v\n', '%3Ftoken%3D\\\\', '&amp;jwt=abc', '#access_token=xyz', 'cookie: a=b; c=d', "{'token': 'q'}"];
  for (let i = 0; i < 400; i++) {
    const msg = Array.from({ length: 1 + (i % 5) }, (_, j) => pieces[(i * 7 + j * 3) % pieces.length]).join(i % 2 ? ' ' : '\n');
    const once = sanitizeTraceText(msg);
    assert.equal(sanitizeTraceText(once), once, `not idempotent: ${msg}`);
    const value = [{ seq: i, msg, data: { header: msg, nested: { token: msg, list: [msg, msg] } } }];
    const clean = sanitizeTraceValue(value) as Array<{ seq: number; msg: string; data: { header: string; nested: { token: string; list: string[] } } }>;
    assert.equal(clean.length, 1);
    assert.deepEqual(Object.keys(clean[0]), ['seq', 'msg', 'data']);
    assert.equal(clean[0].seq, i);
    assert.equal(clean[0].msg, once);
    assert.equal(clean[0].data.nested.token, '[redacted]');
    assert.equal(clean[0].data.nested.list.length, 2);
    assert.deepEqual(sanitizeTraceValue(clean), clean, 'a second pass changes nothing');
  }
});

test('the attack cases of the sanitizer review: encodings, userinfo, headers, key spellings, prose', () => {
  const cases: Array<[string, string]> = [
    ['https://site.test/?return=https%253A%252F%252Fcdn.test%252Fimg%253Ftoken%253DEX1', 'https://site.test/?return=https%253A%252F%252Fcdn.test%252Fimg%253Ftoken%253D[redacted]'],
    ['https://app.test/login?next=https%3A%2F%2Fcdn.test%2Fcb%23access_token%3DEX2', 'https://app.test/login?next=https%3A%2F%2Fcdn.test%2Fcb%23access_token%3D[redacted]'],
    ['https://john@corp.com:EX3@jira.corp.com/x', 'https://jira.corp.com/x'],
    ['//user:EX4@host/x', '//host/x'],
    ['https:\\/\\/user:EX5@host\\/x', 'https:\\/\\/host\\/x'],
    ['https%3A%2F%2Fuser%3AEX6%40host%2Fx', 'https%3A%2F%2Fhost%2Fx'],
    ['Authorization: SSWS 00aBcDeFgHiJkLmN', 'Authorization: SSWS [redacted]'],
    ['Authorization: Digest username="bob", response="6629fae4"', 'Authorization: Digest [redacted]'],
    ['cookie: atlassian.xsrf.token=BKP1; tenant.session.token=eyJx', 'cookie: [redacted]'],
    ['x-api-key: pmkey1234567890abc', 'x-api-key: [redacted]'],
    ['x-api-key: abc', 'x-api-key: abc'], // a short value is not taken for a key
    ['{"Authorization":"Basic dXNlcjpwYXNz","b":1}', '{"Authorization":"[redacted]","b":1}'],
    ["{'token': 'EX7'}", "{'token': '[redacted]'}"],
    ['client_secret=EX8&grant_type=client_credentials', 'client_secret=[redacted]&grant_type=client_credentials'],
    ['body: password=EX9', 'body: password=[redacted]'],
    ['https://a/?token&#61;EX10', 'https://a/?token&#61;[redacted]'],
    ['https://a/x\\u003ftoken=EX11', 'https://a/x\\u003ftoken=[redacted]'],
    ['https://a/?token[0]=EX12', 'https://a/?token[0]=[redacted]'],
    ['?%74oken=EX13&X%2DAmz%2DSignature=EX14&access%5Ftoken=EX15', '?%74oken=[redacted]&X%2DAmz%2DSignature=[redacted]&access%5Ftoken=[redacted]'],
    ['Customer is on the Basic subscription.', 'Customer is on the Basic subscription.'],
    ["Option value 'Basic plan-2026' is not valid", "Option value 'Basic plan-2026' is not valid"],
    ['Bearer of the document', 'Bearer of the document'],
    ['&nbsp;key=NEF-1 and /rest/api/3/application-properties?key=jira.title', '&nbsp;key=NEF-1 and /rest/api/3/application-properties?key=jira.title']
  ];
  for (const [input, expected] of cases) assert.equal(sanitizeTraceText(input), expected, input);
  const data = sanitizeTraceData({ authToken: 'S', 'X-Auth-Token': 'S', signature: 'S', 'x-amz-signature': 'S', 'x-amz-date': '2026', key: 'NEF-1',
    ['https://a/?token=K1']: 1, ['https://a/?token=K2']: 2 }) as Record<string, unknown>;
  assert.deepEqual(data, { authToken: '[redacted]', 'X-Auth-Token': '[redacted]', signature: '[redacted]', 'x-amz-signature': '[redacted]', 'x-amz-date': '2026', key: 'NEF-1',
    'https://a/?token=[redacted]': 1, 'https://a/?token=[redacted] (2)': 2 });
});

test('the second review round: entity quotes, compound names, header prose, Basic words, pasted credentials', async () => {
  const { adfToHtml } = await import('../services/jira/adfHelper.js');
  const html = adfToHtml({ type: 'doc', version: 1, content: [{ type: 'codeBlock', content: [{ type: 'text', text: '{"username": "svc-sync", "password": "hunter2SecretPw", "x-api-key": "k-SECRET-2"}' }] }] } as never);
  const clean = sanitizeTraceText(html);
  assert.ok(!clean.includes('hunter2SecretPw') && !clean.includes('k-SECRET-2') && clean.includes('svc-sync'), clean);
  const kept = [
    '<div>Hello team,</div><div>Authorization: pending manager approval</div><div>Laptop model: ThinkPad X1</div>',
    'project = SD AND "Manager Authorization" = Approved ORDER BY key', 'Cookie: chocolate chip',
    'Grant basic read/write access to the share', 'Basic Input/Output System (BIOS) update failed', 'Request Basic SharePoint access for John',
    'Basic PowerShell training', 'Basic Office365 license'
  ];
  for (const text of kept) assert.equal(sanitizeTraceText(text), text, text);
  const cases: Array<[string, string]> = [
    ['curl -u admin@corp.com:ATATT3xFfGF0aB1cD2eF3gH4iJ5kL6mN7oP8q https://acme.atlassian.net', 'curl -u [redacted] https://acme.atlassian.net'],
    ['curl --user Ab12Cd34Ef56Gh78Ij90:X https://acme.freshservice.com', 'curl --user [redacted] https://acme.freshservice.com'],
    ['token ATATT3xFfGF0aB1cD2eF3gH4iJ5kL6mN7oP8q pasted', 'token [redacted] pasted'],
    ["password='S3CRET'", "password='[redacted]'"],
    ['export JIRA_API_TOKEN="S3CRET"', 'export JIRA_API_TOKEN="[redacted]"'],
    ['GET https://svc:pa%2Fss@proxy.corp:8080/x failed', 'GET https://proxy.corp:8080/x failed'],
    ['?next=https%253A%252F%252Fsvc%253Asvcpw%2540host%252Fx', '?next=https%253A%252F%252Fhost%252Fx'],
    ['<img src="https://s3/x?a=1&amp;X-Amz-Signature&#X3D;SIGv4abc">', '<img src="https://s3/x?a=1&amp;X-Amz-Signature&#X3D;[redacted]">'],
    [`{"access_token":"eyJ${'A1b2C3d4'.repeat(520)}","token_type":"bearer"}`, '{"access_token":"[redacted]","token_type":"bearer"}'],
    ['{"password": 12345678, "expires_in": 3600}', '{"password": "[redacted]", "expires_in": 3600}']
  ];
  for (const [input, expected] of cases) assert.equal(sanitizeTraceText(input), expected, input.slice(0, 80));
  assert.deepEqual(sanitizeTraceData({ cf_temporary_password: 'T1', newPassword: 'T2', api_secret: 'T3', hasPassword: true, cf_secret_question: 'Pet?', nextPageToken: 'n', syncToken: 's' }),
    { cf_temporary_password: '[redacted]', newPassword: '[redacted]', api_secret: '[redacted]', hasPassword: true, cf_secret_question: 'Pet?', nextPageToken: 'n', syncToken: 's' });
  const named = { headers: [{ name: 'Cookie', value: 'tenant.session.token=SIG' }], header: [{ key: 'x-api-key', value: 'pm1' }], tuples: [['X-Api-Key', 'k1'], ['Accept', 'json']], option: { id: '1', value: 'Hardware', name: 'Category' } };
  const expected = { headers: [{ name: 'Cookie', value: '[redacted]' }], header: [{ key: 'x-api-key', value: '[redacted]' }], tuples: [['X-Api-Key', '[redacted]'], ['Accept', 'json']], option: { id: '1', value: 'Hardware', name: 'Category' } };
  assert.deepEqual(sanitizeTraceData(named), expected);
  assert.deepEqual(sanitizeTraceValue(named), expected);
  const collided = sanitizeTraceValue(JSON.parse('{"see ?token=A Cookie:": 1, "see ?token=B Cookie:": 2}'));
  assert.deepEqual(sanitizeTraceValue(collided), collided, 'a suffixed key is stable');
});
