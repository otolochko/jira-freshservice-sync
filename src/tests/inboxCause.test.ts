import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jobCause, jobGroupId } from '../services/health/inboxCause.js';
import { redactError } from '../services/http/logSafety.js';
import { classifySyncError, ERROR_CATEGORIES, errorCategoryOf } from '../services/queue/errorClassifier.js';
import { loadWebModule, plain } from './helpers/dashboardHarness.js';

// The Inbox groups standalone FAILED jobs by rule, direction and cause (JFSHD-172). The cause is read from the stored
// classifier text (`queue_jobs.last_error`), so these tests pin the contract between the classifier's templates and
// errorCategoryOf, and what jobCause keeps and replaces.

const { errorHint } = loadWebModule('src/web/errorHints.ts');
const hintCode = (text: string) => plain(errorHint(text))?.code ?? null;

/** An error shaped like an axios one: a response status, an optional body and headers. */
function axiosLike(status: number, options: { message?: string; data?: unknown; headers?: Record<string, string> } = {}) {
  return Object.assign(new Error(options.message ?? `Request failed with status code ${status}`), {
    isAxiosError: true, response: { status, data: options.data, headers: options.headers ?? {} }
  });
}

const FIELD_A = 'HTTP 400 Field Validation Error: customfield_10050: Performance Details is required.';
const FIELD_B = 'HTTP 400 Field Validation Error: customfield_10051: Justification is required.';

// --- Classifier contract ---------------------------------------------------------------------

const CLASSIFIED: Array<[string, unknown]> = [
  ['400', axiosLike(400, { data: { errors: { customfield_1: 'Field is required' } } })],
  ['405', axiosLike(405)],
  ['413', axiosLike(413)],
  ['422', axiosLike(422, { data: { errors: [{ field: 'cf_a', code: 'missing_field', message: 'It should not be blank' }], description: 'Validation failed' } })],
  ['401', axiosLike(401)],
  ['403', axiosLike(403)],
  ['404', axiosLike(404)],
  ['409', axiosLike(409)],
  ['429 without retry-after', axiosLike(429)],
  ['429 with retry-after', axiosLike(429, { headers: { 'retry-after': '43' } })],
  ['500 plain', axiosLike(500)],
  ['500 with CircuitBreaker text', axiosLike(500, { data: { message: 'CircuitBreaker open' } })],
  ['500 with an HTML body', axiosLike(500, { data: '<html><head><title>Internal error</title></head></html>' })],
  ['500 without a message', { response: { status: 500 } }],
  ['502', axiosLike(502)],
  ['503', axiosLike(503)],
  ['504', axiosLike(504)],
  ['network error', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })],
  ['plain Error', new Error('boom')],
  ['error without message', {}],
  ['network error without a message', Object.assign(new Error(''), { code: 'ECONNREFUSED' })],
  ['404 with a blank body', { response: { status: 404, data: '\n' } }],
  ['400 with a blank body', { response: { status: 400, data: ' ' } }],
  ['503 with a blank body', { response: { status: 503, data: '\r\n' } }]
];

test('errorCategoryOf reads back the category classifySyncError gave, also after redactError', () => {
  const seen = new Set<string>();
  for (const [name, error] of CLASSIFIED) {
    const { category, sanitizedMessage } = classifySyncError(error);
    assert.equal(errorCategoryOf(sanitizedMessage), category, `${name}: ${sanitizedMessage}`);
    assert.equal(errorCategoryOf(redactError(sanitizedMessage)), category, `${name} (redacted)`);
    // The Inbox reads the stored text through jobCause, whose whitespace handling must not lose the template.
    assert.equal(jobCause(sanitizedMessage).category, category, `${name} (jobCause)`);
    seen.add(category);
  }
  // Every category but the default one is reached, so a changed template cannot slip through unnoticed.
  assert.deepEqual([...seen].sort(), [...ERROR_CATEGORIES].sort());
});

test('jobCause: a template with an empty detail keeps its category and the trimmed template as the cause', () => {
  const cases: Array<[unknown, string]> = [
    [Object.assign(new Error(''), { code: 'ECONNREFUSED' }), 'Network Socket Error (ECONNREFUSED):'],
    [{ response: { status: 404, data: '\n' } }, 'HTTP 404 Entity Not Found (Deleted or moved):'],
    [{ response: { status: 400, data: ' ' } }, 'HTTP 400 Field Validation Error:'],
    [{ response: { status: 503, data: '\r\n' } }, 'HTTP 503 Upstream Service Outage / Gateway Timeout:']
  ];
  for (const [error, cause] of cases) {
    const classified = classifySyncError(error);
    assert.notEqual(classified.category, 'UNKNOWN', cause);
    assert.deepEqual(jobCause(classified.sanitizedMessage), { category: classified.category, cause });
  }
  assert.deepEqual(cases.map(([error]) => classifySyncError(error).category), ['NETWORK_ERROR', 'NOT_FOUND', 'VALIDATION', 'UPSTREAM_OUTAGE']);
});

test('errorCategoryOf: text the classifier did not produce is UNKNOWN', () => {
  for (const text of ['Corrupt job payload', 'Interrupted job exhausted its retry budget', 'HTTP 400 priority', 'Request failed with status code 404', null, undefined]) {
    assert.equal(errorCategoryOf(text), 'UNKNOWN', String(text));
  }
});

test('ERROR_CATEGORIES lists the eight categories once', () => {
  assert.equal(ERROR_CATEGORIES.length, 8);
  assert.equal(new Set(ERROR_CATEGORIES).size, 8);
  assert.deepEqual([...ERROR_CATEGORIES].sort(), ['AUTH', 'CONFLICT', 'NETWORK_ERROR', 'NOT_FOUND', 'RATE_LIMIT', 'UNKNOWN', 'UPSTREAM_OUTAGE', 'VALIDATION']);
});

// --- jobCause ---------------------------------------------------------------------

test('jobCause: different required fields are different causes, the same text (whitespace aside) is one', () => {
  const a = jobCause(FIELD_A);
  assert.equal(a.category, 'VALIDATION');
  assert.equal(a.cause, FIELD_A);
  assert.notEqual(a.cause, jobCause(FIELD_B).cause);
  assert.deepEqual(jobCause(FIELD_A), a);
  assert.deepEqual(jobCause(`HTTP 400 Field Validation Error:\n customfield_10050:\t Performance   Details is required.  `), a);

  const cfA = 'HTTP 422 Unprocessable Entity: cf_a (missing_field): It should not be blank as this is a mandatory field; Validation failed';
  const cfB = cfA.replace('cf_a', 'cf_b');
  assert.notEqual(jobCause(cfA).cause, jobCause(cfB).cause);
  assert.equal(jobCause(cfA).category, 'VALIDATION');
  assert.match(jobCause(cfA).cause!, /cf_a \(missing_field\)/);
});

// Stored errors never start with whitespace (the classifier's templates start with their label), but the category is now read
// before the trim: leading whitespace gives UNKNOWN and another group id than the same text without it.
test('jobCause: leading whitespace does not change the category', () => {
  assert.deepEqual(jobCause(`  ${FIELD_A}`), jobCause(FIELD_A));
  assert.equal(jobGroupId('j1', 'r1', 'FRESH_TO_JIRA', `\n${FIELD_A}`), jobGroupId('j1', 'r1', 'FRESH_TO_JIRA', FIELD_A));
});

test('jobCause: a 429 drops the retry delay', () => {
  const four = jobCause('HTTP 429 Rate Limit Exceeded: Too many requests. Retrying in 4s.');
  const fortyThree = jobCause('HTTP 429 Rate Limit Exceeded: Too many requests. Retrying in 43s.');
  assert.deepEqual(four, fortyThree);
  assert.equal(four.category, 'RATE_LIMIT');
  assert.equal(four.cause, 'HTTP 429 Rate Limit Exceeded: Too many requests.');
  // The real classifier text, delays from the Retry-After header.
  const fromClassifier = (retryAfter: string) => jobCause(classifySyncError(axiosLike(429, { headers: { 'retry-after': retryAfter } })).sanitizedMessage);
  assert.deepEqual(fromClassifier('7'), fromClassifier('120'));
  assert.equal(fromClassifier('7').category, 'RATE_LIMIT');
  assert.doesNotMatch(fromClassifier('7').cause!, /Retrying/);
});

test('jobCause: a missing Jira transition keeps the target status only', () => {
  const causes = [
    'No Jira transition to status Done for ISM-93',
    'No Jira transition to status Done for SD-1 (stopped at "In Progress" after 2 transitions)',
    'No Jira transition to status Done for SD-1 (stopped at "In Progress" after 1 transition)'
  ].map(text => jobCause(text).cause);
  assert.deepEqual(causes, Array(3).fill('No Jira transition to status Done'));
  assert.equal(jobCause('No Jira transition to status Done for ISM-93').category, 'UNKNOWN');
  assert.notEqual(jobCause('No Jira transition to status To Do for SD-1').cause, jobCause('No Jira transition to status Done for SD-1').cause);
  assert.equal(jobCause('No Jira transition to status Waiting for support for SD-1').cause, 'No Jira transition to status Waiting for support');
});

test('jobCause: a record lock that stayed busy names no record', () => {
  const link = jobCause('Sync already in progress for link:7f0a1c52-3d9e-4b6a-8c21-5e4f9a0b7d13');
  const fresh = jobCause('Sync already in progress for fresh:7f0a1c52-3d9e-4b6a-8c21-5e4f9a0b7d13:105');
  assert.deepEqual(link, fresh);
  assert.equal(link.cause, 'Sync already in progress for <record>');
});

test('jobCause replaces the identifiers of one record', () => {
  const uuid = '7f0a1c52-3d9e-4b6a-8c21-5e4f9a0b7d13';
  assert.equal(jobCause(`Link ${uuid} is gone`).cause, 'Link <id> is gone');
  assert.equal(jobCause(`Link ${uuid.toUpperCase()} is gone`).cause, 'Link <id> is gone');
  assert.equal(jobCause('Cannot notify jane.doe+x@example.com now').cause, 'Cannot notify <email> now');
  assert.equal(jobCause('Parent SD-12 and ISM_2-9 are linked').cause, 'Parent <issue> and <issue> are linked');
  assert.equal(jobCause('Ticket #105 was merged into #7').cause, 'Ticket #<id> was merged into #<id>');
  assert.equal(jobCause('Failed FRESH_TO_JIRA 105 and JIRA_TO_FRESH 7').cause, 'Failed FRESH_TO_JIRA <id> and JIRA_TO_FRESH <id>');
  assert.equal(jobCause('Intent syncintent0123456789abcdef0123456789abcdef is open').cause, 'Intent [marker] is open');
  assert.equal(jobCause('Comment [###jira-sync-hub:comment|r1|l1|c-9] was not delivered').cause, 'Comment [marker] was not delivered');
  // Same failure, other record: one cause.
  assert.equal(jobCause('Cannot find #105 for SD-1').cause, jobCause('Cannot find #2290 for ISM-93').cause);
});

test('jobCause keeps field ids, host names and other numbers', () => {
  assert.equal(jobCause('Field customfield_10050 and cf_x are required').cause, 'Field customfield_10050 and cf_x are required');
  assert.notEqual(jobCause('getaddrinfo EAI_AGAIN a.atlassian.net').cause, jobCause('getaddrinfo EAI_AGAIN b.freshservice.com').cause);
  assert.match(jobCause('getaddrinfo EAI_AGAIN a.atlassian.net').cause!, /a\.atlassian\.net/);
  assert.notEqual(jobCause('Unsupported Freshworks task status 6').cause, jobCause('Unsupported Freshworks task status 7').cause);
  assert.equal(jobCause('Unsupported Freshworks task status 6').cause, 'Unsupported Freshworks task status 6');
});

test('jobCause redacts like the Inbox does and never keeps a secret', () => {
  const { cause } = jobCause('failed https://x.example.com/a Bearer secret-token token=abc123');
  assert.equal(cause, 'failed [URL] [credentials] token=[redacted]');
  for (const secret of ['x.example.com', 'secret-token', 'abc123']) assert.ok(!cause!.includes(secret), secret);
  assert.equal(jobCause('call https://a.example.com/x?y=1').cause, 'call [URL]');
  assert.equal(jobCause('auth Bearer abc').cause, 'auth [credentials]');
  assert.equal(jobCause('with token=abc').cause, 'with token=[redacted]');
});

test('jobCause: a text without a known template groups only with identical text', () => {
  assert.notEqual(jobCause('Something odd happened').cause, jobCause('Something else happened').cause);
  assert.deepEqual(jobCause('Something odd happened'), jobCause('Something odd happened'));
  assert.deepEqual(jobCause('Something odd happened'), { category: 'UNKNOWN', cause: 'Something odd happened' });
});

test('jobCause: no error text is no cause', () => {
  for (const text of [null, undefined, '', '   ', '\n\t ']) assert.deepEqual(jobCause(text), { category: 'UNKNOWN', cause: null }, JSON.stringify(text));
});

test('the hint of an error survives the cause replacements', () => {
  const texts = [
    "HTTP 400 Field Validation Error: customfield_10191: Field 'customfield_10191' cannot be set. It is not on the appropriate screen, or unknown.",
    'HTTP 400 Field Validation Error: business_rules (invalid_value): Resolution Note is required; Validation failed',
    'No Jira transition to status Done for SD-1',
    'No Jira transition to status Done for SD-1 (stopped at "In Progress" after 1 transition)',
    'HTTP 401 Authentication/Permission Denied: Unauthorized',
    'HTTP 429 Rate Limit Exceeded: Too many requests. Retrying in 60s.'
  ];
  for (const text of texts) {
    const expected = hintCode(text);
    assert.ok(expected, `${text} has a hint`);
    assert.equal(hintCode(jobCause(text).cause!), expected, text);
  }
});

test('jobCause does not backtrack quadratically on a long word before an @', () => {
  const text = `HTTP 400 Field Validation Error: ${'a'.repeat(3000)}@`;
  const started = performance.now();
  for (let i = 0; i < 1000; i++) jobCause(text);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 2000, `1000 calls took ${Math.round(elapsed)} ms`);
});

// --- jobGroupId ---------------------------------------------------------------------

test('jobGroupId: the same rule, direction and cause share an id whatever the record', () => {
  const id = jobGroupId('j1', 'r1', 'FRESH_TO_JIRA', 'No Jira transition to status Done for SD-1');
  assert.match(id, /^[0-9a-f]{24}$/);
  assert.equal(jobGroupId('j2', 'r1', 'FRESH_TO_JIRA', 'No Jira transition to status Done for SD-22 (stopped at "Open" after 2 transitions)'), id);
  assert.equal(jobGroupId('j3', 'r1', 'FRESH_TO_JIRA', 'No Jira transition to status  Done for ISM-93'), id);
  assert.notEqual(jobGroupId('j1', 'r2', 'FRESH_TO_JIRA', 'No Jira transition to status Done for SD-1'), id);
  assert.notEqual(jobGroupId('j1', 'r1', 'JIRA_TO_FRESH', 'No Jira transition to status Done for SD-1'), id);
  assert.notEqual(jobGroupId('j1', 'r1', 'FRESH_TO_JIRA', 'No Jira transition to status To Do for SD-1'), id);
  assert.notEqual(jobGroupId('j1', 'r1', null, 'No Jira transition to status Done for SD-1'), id);
  assert.notEqual(jobGroupId('j1', null, 'FRESH_TO_JIRA', 'No Jira transition to status Done for SD-1'), id);
});

test('jobGroupId: a job without error text is a group of its own', () => {
  for (const text of [null, '', '   ']) {
    const one = jobGroupId('j1', 'r1', 'FRESH_TO_JIRA', text);
    assert.match(one, /^[0-9a-f]{24}$/);
    assert.notEqual(one, jobGroupId('j2', 'r1', 'FRESH_TO_JIRA', text));
    assert.equal(one, jobGroupId('j1', 'r1', 'FRESH_TO_JIRA', text));
  }
});
