import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { loadSyncApp } from './helpers/dashboardHarness.js';

/** A context with a working fetch stub and recorded redirects; `syncApp` and `createApiClient` are loaded. */
function browser(status = 200) {
  const fetches: Array<{ url: string; init: any }> = [];
  const redirects: Array<[string, string]> = [];
  const intervals: Array<() => void> = [];
  const context = vm.createContext({
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { hidden: false, documentElement: { classList: { contains: () => false } } },
    window: { addEventListener: () => {} } as any,
    Headers,
    URL,
    console: { ...console, error: () => {} },
    setInterval: (fn: () => void) => { intervals.push(fn); return intervals.length; },
    fetch: async (url: string, init: any) => {
      fetches.push({ url, init });
      return { ok: status < 400, status, json: async () => ({}) };
    },
  });
  loadSyncApp(context);
  // The window gets its location after the code is loaded: creating a client must not read it.
  context.window.location = {
    origin: 'http://127.0.0.1:3000',
    assign: (url: string) => redirects.push(['assign', url]),
    replace: (url: string) => redirects.push(['replace', url]),
  };
  return { context, fetches, redirects, intervals };
}

test('the client sends same-origin /api/ requests with the session cookie and no redirects', async () => {
  const { context, fetches } = browser();
  const request = context.createApiClient().request;
  await request('/api/stats', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(fetches.length, 1);
  assert.equal(fetches[0].url, 'http://127.0.0.1:3000/api/stats');
  assert.equal(fetches[0].init.method, 'POST');
  assert.equal(fetches[0].init.credentials, 'same-origin');
  assert.equal(fetches[0].init.redirect, 'error');
  assert.equal(fetches[0].init.headers.get('content-type'), 'application/json');
});

test('the client refuses other origins and paths outside /api/ before sending anything', async () => {
  const { context, fetches } = browser();
  const client = context.createApiClient();
  for (const url of ['https://evil.example/api/stats', '//evil.example/api/stats', '/login', '/apix/stats', 'http://127.0.0.1:3001/api/stats']) {
    await assert.rejects(client.request(url), /Invalid API destination/, url);
  }
  assert.equal(fetches.length, 0);
});

test('a 401 redirects each client once to the expired login page', async () => {
  const { context, redirects } = browser(401);
  const first = context.createApiClient();
  const second = context.createApiClient();
  assert.equal(first.redirecting, false);
  await first.request('/api/stats');
  await first.request('/api/logs/runs');
  assert.equal(first.redirecting, true);
  assert.equal(second.redirecting, false);
  await second.request('/api/stats');
  assert.deepEqual(redirects, [['assign', '/login?expired=1'], ['assign', '/login?expired=1']]);
});

test('logout replaces the location with the login page once', async () => {
  const { context, fetches, redirects } = browser();
  const app = context.syncApp(context.createApiClient());
  await app.logout();
  await app.logout();
  assert.deepEqual(fetches.map(f => [f.init.method, f.url]), [['POST', 'http://127.0.0.1:3000/api/logout']]);
  assert.deepEqual(redirects, [['replace', '/login']]);
});

test('after the redirect the 4-second poll sends nothing', async () => {
  const { context, fetches, intervals } = browser(401);
  const client = context.createApiClient();
  const app = context.syncApp(client);
  app.$watch = () => {};
  app.$refs = {};
  await app.init();
  assert.equal(client.redirecting, true);
  assert.equal(intervals.length, 1);
  const sent = fetches.length;
  intervals[0]();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetches.length, sent);
});
