import test from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import Fastify from 'fastify';
import { AxiosError } from 'axios';
import { safeErrorHandler, safeLoggerOptions } from '../services/http/logSafety.js';

function build() {
  const lines: string[] = [];
  const stream = new Writable({ write(chunk, _enc, cb) { lines.push(String(chunk)); cb(); } });
  const app = Fastify({ logger: { level: 'info', stream, ...safeLoggerOptions } });
  app.setErrorHandler(safeErrorHandler);
  return { app, lines };
}

test('Axios errors never leak credentials or upstream bodies to logs or callers', async () => {
  const { app, lines } = build();
  const axiosError = () => new AxiosError(
    'Request failed with status code 401', 'ERR_BAD_REQUEST',
    { headers: { Authorization: 'Basic c2VjcmV0' } } as never,
    { _header: 'Authorization: Basic c2VjcmV0' },
    { status: 401, data: { detail: 'tok_LEAKME123' }, headers: {}, statusText: '', config: { headers: { Authorization: 'Basic c2VjcmV0' } } } as never
  );
  app.get('/boom', async () => { throw axiosError(); });
  app.log.error({ err: axiosError() }, 'direct log');
  const res = await app.inject({ method: 'GET', url: '/boom' });
  await app.close();
  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.json(), { error: 'Internal server error' });
  const everything = [res.body, ...lines].join('\n');
  assert.ok(lines.length >= 2);
  assert.doesNotMatch(everything, /c2VjcmV0/);
  assert.doesNotMatch(everything, /tok_LEAKME123/);
});

test('request Authorization headers are redacted from logs', async () => {
  const { app, lines } = build();
  app.get('/ok', async (req) => { req.log.info({ req: { headers: req.headers } }, 'with headers'); return {}; });
  await app.inject({ method: 'GET', url: '/ok', headers: { authorization: 'Bearer supersecrettoken', cookie: 'sid=abc' } });
  await app.close();
  const everything = lines.join('\n');
  assert.match(everything, /with headers/);
  assert.doesNotMatch(everything, /supersecrettoken|sid=abc/);
});

test('4xx errors keep their status and message', async () => {
  const { app } = build();
  app.post('/v', { schema: { body: { type: 'object', required: ['a'], properties: { a: { type: 'string' } } } } }, async () => ({}));
  const invalid = await app.inject({ method: 'POST', url: '/v', payload: {} });
  const malformed = await app.inject({ method: 'POST', url: '/v', headers: { 'content-type': 'application/json' }, payload: '{bad' });
  await app.close();
  assert.equal(invalid.statusCode, 400);
  assert.match(invalid.json().message, /must have required property 'a'/);
  assert.equal(malformed.statusCode, 400);
});
