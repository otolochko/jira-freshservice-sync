import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { Agent as HttpAgent, createServer, type IncomingHttpHeaders } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import type { AddressInfo } from 'node:net';
import { AlertService } from '../services/notifications/alertService.js';

function setup(config: any = {}, resolve = async () => [{ address: '93.184.216.34', family: 4 as const }]) {
  const db: any = { getNotifications: () => ([{ id: 'test-destination', name: 'Test', createdAt: '', updatedAt: '', enabled: true, channel: 'GENERIC_WEBHOOK', webhookUrl: 'https://hooks.invalid/x', notifyOnFailure: true, notifyOnPermanentFailOnly: true, ...config }]) };
  const posts: any[] = [];
  let release: (() => void) | undefined;
  let fail = false;
  const post = async (_url: string, body: any) => {
    posts.push(body);
    if (release === undefined) await new Promise<void>(r => { release = r; });
    if (fail) throw new Error('webhook down');
    return { status: 200 };
  };
  const alert = (entityKey: string, permanent = true) => ({ title: 't', message: 'm', entityKey, error: 'boom', permanent });
  return { service: new AlertService(db, { resolve, post }), posts, alert, release: () => { const r = release; release = () => {}; r?.(); }, failNext: () => { fail = true; },
    restore: () => {} };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('alerts are queued without waiting for the webhook', async () => {
  const f = setup();
  try {
    // The webhook never answers until released; the call must still return.
    assert.equal(await f.service.sendFailureAlert(f.alert('P-1')), true);
    await tick();
    assert.equal(f.posts.length, 1);
    assert.equal(await f.service.sendFailureAlert(f.alert('P-1')), false); // deduplicated while in flight
    f.release();
  } finally { f.restore(); }
});

test('a failed delivery does not silence the next alert for the same entity', async () => {
  const f = setup();
  try {
    f.failNext();
    f.release();
    await f.service.sendFailureAlert(f.alert('P-1'));
    await tick();
    assert.equal(await f.service.sendFailureAlert(f.alert('P-1')), true);
    await tick();
    assert.equal(f.posts.length, 2);
  } finally { f.restore(); }
});

test('a destination cap limits a burst and the next period reports what was suppressed', async () => {
  const f = setup();
  try {
    f.release();
    const results = [];
    for (let i = 0; i < 25; i++) results.push(await f.service.sendFailureAlert(f.alert(`P-${i}`)));
    await tick();
    assert.equal(results.filter(Boolean).length, 10);
    assert.equal(f.posts.length, 10);

    (f.service as any).destinations.get('test-destination').windowStart = Date.now() - 600_001;
    await f.service.sendFailureAlert(f.alert('P-next'));
    await tick();
    assert.match(f.posts[10].message, /15 further alerts were suppressed/);
  } finally { f.restore(); }
});

test('notification flags are honoured', async () => {
  const off = setup({ notifyOnFailure: false });
  try { off.release(); assert.equal(await off.service.sendFailureAlert(off.alert('P-1')), false); } finally { off.restore(); }

  const permanentOnly = setup();
  try {
    permanentOnly.release();
    assert.equal(await permanentOnly.service.sendFailureAlert(permanentOnly.alert('P-1', false)), false);
    assert.equal(await permanentOnly.service.sendFailureAlert(permanentOnly.alert('P-1', true)), true);
    await tick();
  } finally { permanentOnly.restore(); }

  const every = setup({ notifyOnPermanentFailOnly: false });
  try {
    every.release();
    assert.equal(await every.service.sendFailureAlert(every.alert('P-1', false)), true);
    await tick();
  } finally { every.restore(); }
});

test('webhook SSRF validation blocks unsafe URLs, private DNS answers, and pins resolved IP', async () => {
  const priorCustom = process.env.ALLOW_CUSTOM_PROVIDER_HOSTS;
  delete process.env.ALLOW_CUSTOM_PROVIDER_HOSTS;
  try {
    for (const webhookUrl of [
      'http://hooks.example.com/hook',
      'file:///etc/passwd',
      'https://user:pass@hooks.example.com/hook',
      'https://user@hooks.example.com/hook',
      'https://127.0.0.1/hook',
      'https://169.254.169.254/latest',
      'https://[::1]/hook',
      'https://8.8.8.8/hook',
      'https://localhost/hook',
      'https://localhost./hook',
      'https://sub.localhost/hook',
      'https://alerts.local/hook',
      'https://alerts.internal/hook',
      'https://alerts.internal./hook',
      'https://intranet/hook'
    ]) {
      let resolved = 0;
      let posted = 0;
      const db: any = { getNotifications: () => ([{ id: 'd1', name: 'T', createdAt: '', updatedAt: '', enabled: true, channel: 'GENERIC_WEBHOOK', webhookUrl, notifyOnFailure: true, notifyOnPermanentFailOnly: true }]) };
      const service = new AlertService(db, {
        resolve: async () => { resolved++; return [{ address: '93.184.216.34', family: 4 }]; },
        post: async () => { posted++; }
      });
      assert.deepEqual(await service.sendTestAlert(), { success: false, error: 'Webhook delivery failed; check the destination and try again' }, webhookUrl);
      await service.sendFailureAlert({ title: 't', message: 'm', entityKey: 'P-1', error: 'e', permanent: true });
      await tick();
      assert.equal(resolved, 0, webhookUrl);
      assert.equal(posted, 0, webhookUrl);
    }

    for (const addresses of [
      [],
      [{ address: '127.0.0.1', family: 4 as const }],
      [{ address: '10.0.0.1', family: 4 as const }],
      [{ address: '169.254.169.254', family: 4 as const }],
      [{ address: '172.16.0.1', family: 4 as const }],
      [{ address: '192.168.1.1', family: 4 as const }],
      [{ address: '::1', family: 6 as const }],
      [{ address: 'fe80::1', family: 6 as const }],
      [{ address: 'fc00::1', family: 6 as const }],
      [{ address: '::ffff:127.0.0.1', family: 6 as const }],
      [{ address: '93.184.216.34', family: 4 as const }, { address: '127.0.0.1', family: 4 as const }]
    ]) {
      let posted = 0;
      const db: any = { getNotifications: () => ([{ id: 'd1', name: 'T', createdAt: '', updatedAt: '', enabled: true, channel: 'GENERIC_WEBHOOK', webhookUrl: 'https://rebind.example.com/hook', notifyOnFailure: true, notifyOnPermanentFailOnly: true }]) };
      const service = new AlertService(db, {
        resolve: async () => addresses,
        post: async () => { posted++; }
      });
      assert.equal((await service.sendTestAlert()).success, false);
      await service.sendFailureAlert({ title: 't', message: 'm', entityKey: 'P-1', error: 'e', permanent: true });
      await tick();
      assert.equal(posted, 0);
    }

    // DNS failure also blocks delivery.
    {
      let posted = 0;
      const db: any = { getNotifications: () => ([{ id: 'd1', name: 'T', createdAt: '', updatedAt: '', enabled: true, channel: 'GENERIC_WEBHOOK', webhookUrl: 'https://missing.example.com/hook', notifyOnFailure: true, notifyOnPermanentFailOnly: true }]) };
      const service = new AlertService(db, {
        resolve: async () => { throw new Error('ENOTFOUND'); },
        post: async () => { posted++; }
      });
      assert.equal((await service.sendTestAlert()).success, false);
      assert.equal(posted, 0);
    }

    // Valid public resolution pins the resolved IP on temporary agents and destroys them in finally.
    {
      const captured: any[] = [];
      let destroyedCount = 0;
      const db: any = { getNotifications: () => ([{ id: 'd1', name: 'T', createdAt: '', updatedAt: '', enabled: true, channel: 'GENERIC_WEBHOOK', webhookUrl: 'https://hooks.example.com/ok', notifyOnFailure: true, notifyOnPermanentFailOnly: true }]) };
      const service = new AlertService(db, {
        resolve: async () => [{ address: '2606:4700:4700::1111', family: 6 }],
        post: async (_url, _data, config) => {
          captured.push(config);
          for (const agent of [config?.httpAgent, config?.httpsAgent]) {
            const origDestroy = agent.destroy.bind(agent);
            agent.destroy = () => { destroyedCount++; return origDestroy(); };
          }
          throw new Error('simulated post failure');
        }
      });
      assert.equal((await service.sendTestAlert()).success, false);
      assert.equal(captured.length, 1);
      assert.equal(captured[0].proxy, false);
      assert.equal(captured[0].maxRedirects, 0);
      assert.ok(captured[0].httpAgent instanceof HttpAgent);
      assert.ok(captured[0].httpsAgent instanceof HttpsAgent);
      assert.equal(captured[0].httpsAgent.options.family, 6);
      await new Promise<void>(resolve => {
        captured[0].httpsAgent.options.lookup('hooks.example.com', { all: false }, (_err: any, ip: string, fam: number) => {
          assert.equal(ip, '2606:4700:4700::1111');
          assert.equal(fam, 6);
          resolve();
        });
      });
      assert.equal(destroyedCount, 2);
    }

    // ALLOW_CUSTOM_PROVIDER_HOSTS=true lifts host/scheme checks while still blocking embedded credentials and non-HTTP schemes.
    process.env.ALLOW_CUSTOM_PROVIDER_HOSTS = 'true';
    {
      const urls: string[] = [];
      const db: any = { getNotifications: () => ([{ id: 'd1', name: 'T', createdAt: '', updatedAt: '', enabled: true, channel: 'GENERIC_WEBHOOK', webhookUrl: 'http://alerts.internal:8080/hook', notifyOnFailure: true, notifyOnPermanentFailOnly: true }]) };
      const service = new AlertService(db, {
        resolve: async () => { throw new Error('must not resolve custom hosts'); },
        post: async (url) => { urls.push(url); }
      });
      assert.deepEqual(await service.sendTestAlert(), { success: true });
      assert.deepEqual(urls, ['http://alerts.internal:8080/hook']);

      for (const bad of ['https://user:pass@alerts.internal/hook', 'file:///etc/passwd']) {
        const badDb: any = { getNotifications: () => ([{ id: 'd1', name: 'T', createdAt: '', updatedAt: '', enabled: true, channel: 'GENERIC_WEBHOOK', webhookUrl: bad, notifyOnFailure: true, notifyOnPermanentFailOnly: true }]) };
        assert.equal((await new AlertService(badDb, { post: async () => { assert.fail('must not post'); } }).sendTestAlert()).success, false);
      }
    }
  } finally {
    if (priorCustom === undefined) delete process.env.ALLOW_CUSTOM_PROVIDER_HOSTS;
    else process.env.ALLOW_CUSTOM_PROVIDER_HOSTS = priorCustom;
  }
});

// --- Routing to sync rules, system alerts and signed generic webhooks (JFSHD-130) ---

interface Call { url: string; body: any; options: any }

const SECRET = 'signing-secret-0123456789';
const failure = { title: 'Jira ABC-1 Sync Failure', message: 'Не вдалося синхронізувати ABC-1 ⟷ 42.', entityKey: 'ABC-1', triggerSource: 'POLLING', error: 'Request failed with status code 500', permanent: true };
const genericPayload = (timestamp: string) => ({ event: 'sync_failure', title: failure.title, message: failure.message, entityKey: failure.entityKey, triggerSource: failure.triggerSource, error: failure.error, timestamp });
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** What a receiver recomputes: HMAC-SHA256 over `<timestamp>.<raw body>`. */
const signature = (timestamp: string, body: string | Buffer) => `sha256=${createHmac('sha256', SECRET).update(`${timestamp}.`).update(body).digest('hex')}`;

/** Several destinations keyed by id (also the last segment of their URL), a post stub that keeps (url, body, options), and change() to edit a stored one. */
function fanout(destinations: Record<string, object>) {
  const records = new Map<string, any>(Object.entries(destinations).map(([id, config]) => [id, { id, name: id, createdAt: '', updatedAt: '', enabled: true, channel: 'GENERIC_WEBHOOK', webhookUrl: `https://hooks.invalid/${id}`, notifyOnFailure: true, notifyOnPermanentFailOnly: true, ...config }]));
  const db: any = { getNotifications: () => [...records.values()] };
  const calls: Call[] = [];
  const service = new AlertService(db, {
    resolve: async () => [{ address: '93.184.216.34', family: 4 as const }],
    post: async (url, body, options) => { calls.push({ url, body, options }); return { status: 200 }; }
  });
  return {
    service, calls,
    change: (id: string, patch: object) => { records.set(id, { ...records.get(id), ...patch }); },
    state: (id: string) => (service as any).destinations.get(id),
    /** Sends one failure alert and returns the ids of the destinations it was posted to. */
    send: async (entityKey: string, integrationId?: string) => {
      const from = calls.length;
      await service.sendFailureAlert({ title: 't', message: 'm', entityKey, integrationId, error: 'boom', permanent: true });
      await tick();
      return calls.slice(from).map(call => call.url.replace('https://hooks.invalid/', '')).sort();
    }
  };
}

test('a rule failure reaches only the destinations routed to that rule or to every rule', async () => {
  const f = fanout({
    all: {},
    empty: { integrationIds: [] },
    a: { integrationIds: ['rule-a'] },
    b: { integrationIds: ['rule-b'] },
    ab: { integrationIds: ['rule-b', 'rule-a'] },
    // Its only rule was deleted: the stale id matches nothing, and the list is not read as "every rule".
    gone: { integrationIds: ['rule-deleted'] }
  });
  assert.deepEqual(await f.send('P-1', 'rule-a'), ['a', 'ab', 'all', 'empty']);
  assert.deepEqual(await f.send('P-2', 'rule-b'), ['ab', 'all', 'b', 'empty']);
  assert.deepEqual(await f.send('P-3', 'rule-c'), ['all', 'empty']);

  // Nothing is queued when no destination is routed to the rule.
  const scoped = fanout({ a: { integrationIds: ['rule-a'] } });
  assert.equal(await scoped.service.sendFailureAlert({ ...failure, integrationId: 'rule-b' }), false);
  await tick();
  assert.equal(scoped.calls.length, 0);
});

test('an alert without a rule is a system alert, sent unless the destination excludes system alerts', async () => {
  const f = fanout({
    omitted: {},
    on: { includeSystemAlerts: true },
    off: { includeSystemAlerts: false },
    scopedOn: { integrationIds: ['rule-a'] },
    scopedOff: { integrationIds: ['rule-a'], includeSystemAlerts: false }
  });
  // The rule list does not filter a system alert ...
  assert.deepEqual(await f.send('backup'), ['omitted', 'on', 'scopedOn']);
  // ... and the system alert switch does not filter a rule failure.
  assert.deepEqual(await f.send('P-1', 'rule-a'), ['off', 'omitted', 'on', 'scopedOff', 'scopedOn']);
});

test('an alert routed elsewhere uses no deduplication slot or budget of a destination and is not reported there as suppressed', async () => {
  // Deduplication: the same entity and error (two rules can sync one record) give the same key.
  const dedupe = fanout({ a: { integrationIds: ['rule-a'] } });
  assert.deepEqual(await dedupe.send('P-1', 'rule-b'), []);
  assert.deepEqual(await dedupe.send('P-1', 'rule-a'), ['a']);
  assert.deepEqual(await dedupe.send('P-1', 'rule-a'), []);

  // Budget: 25 failures of rule B fill only B's destination.
  const f = fanout({ a: { integrationIds: ['rule-a'] }, b: { integrationIds: ['rule-b'] } });
  for (let i = 0; i < 25; i++) await f.service.sendFailureAlert({ title: 't', message: 'm', entityKey: `B-${i}`, integrationId: 'rule-b', error: 'boom', permanent: true });
  await tick();
  assert.equal(f.calls.length, 10);
  assert.ok(f.calls.every(call => call.url.endsWith('/b')));
  assert.deepEqual(await f.send('A-1', 'rule-a'), ['a']);

  // Next period: A's destination has nothing to report, B's reports its own 15.
  for (const id of ['a', 'b']) f.state(id).windowStart = Date.now() - 600_001;
  assert.deepEqual(await f.send('A-2', 'rule-a'), ['a']);
  assert.equal(f.calls.at(-1)!.body.message, 'm');
  assert.deepEqual(await f.send('B-next', 'rule-b'), ['b']);
  assert.match(f.calls.at(-1)!.body.message, /15 further alerts were suppressed/);
});

test('changing the rule list, the system alert switch or the signing secret of a destination resets its deduplication', async () => {
  const changes: [string, object, object][] = [
    ['integrationIds', { integrationIds: ['rule-a'] }, { integrationIds: ['rule-a', 'rule-b'] }],
    ['includeSystemAlerts', { includeSystemAlerts: true }, { includeSystemAlerts: false }],
    ['signingSecret', { signingSecret: SECRET }, { signingSecret: `${SECRET}-replaced` }]
  ];
  for (const [field, before, after] of changes) {
    const f = fanout({ d: before });
    assert.deepEqual(await f.send('P-1', 'rule-a'), ['d'], field);
    assert.deepEqual(await f.send('P-1', 'rule-a'), [], field);
    // Control: a field outside the delivery settings keeps the deduplication.
    f.change('d', { name: 'Renamed' });
    assert.deepEqual(await f.send('P-1', 'rule-a'), [], field);
    f.change('d', after);
    assert.deepEqual(await f.send('P-1', 'rule-a'), ['d'], field);
  }
});

test('saving the routing a destination already has keeps its deduplication: stored defaults and another order of the same rules', async () => {
  // A destination saved before routing existed, then saved by the dashboard, which always sends both fields.
  const defaults = fanout({ d: {} });
  assert.deepEqual(await defaults.send('P-1', 'rule-a'), ['d']);
  defaults.change('d', { integrationIds: [], includeSystemAlerts: true });
  assert.deepEqual(await defaults.send('P-1', 'rule-a'), []);

  // Unticking and re-ticking a rule stores the same rules in another order.
  const reordered = fanout({ d: { integrationIds: ['rule-a', 'rule-b'] } });
  assert.deepEqual(await reordered.send('P-1', 'rule-a'), ['d']);
  reordered.change('d', { integrationIds: ['rule-b', 'rule-a'] });
  assert.deepEqual(await reordered.send('P-1', 'rule-a'), []);
});

test('a generic webhook with a signing secret posts the serialised payload with a timestamp and an HMAC-SHA256 signature over both', async () => {
  const priorCustom = process.env.ALLOW_CUSTOM_PROVIDER_HOSTS;
  delete process.env.ALLOW_CUSTOM_PROVIDER_HOSTS;
  try {
    const f = fanout({ plain: {}, blank: { signingSecret: '' }, signed: { signingSecret: SECRET } });
    const to = (id: string, from = 0) => f.calls.slice(from).find(call => call.url.endsWith(`/${id}`))!;

    const before = Math.floor(Date.now() / 1000);
    assert.equal(await f.service.sendFailureAlert(failure), true);
    await tick();
    const after = Math.floor(Date.now() / 1000);
    assert.equal(f.calls.length, 3);

    // Without a secret the request is as before: an object body and no extra header.
    for (const id of ['plain', 'blank']) {
      const { body, options } = to(id);
      assert.match(body.timestamp, ISO_TIME, id);
      assert.deepEqual(body, genericPayload(body.timestamp), id);
      assert.equal('headers' in options, false, id);
    }

    const signed = to('signed');
    assert.equal(typeof signed.body, 'string');
    const sentAt = JSON.parse(signed.body).timestamp;
    assert.match(sentAt, ISO_TIME);
    assert.equal(signed.body, JSON.stringify(genericPayload(sentAt)));
    const timestamp = signed.options.headers['X-SyncHub-Timestamp'];
    assert.match(timestamp, /^\d+$/);
    assert.ok(Number(timestamp) >= before && Number(timestamp) <= after, timestamp);
    assert.deepEqual(signed.options.headers, { 'Content-Type': 'application/json', 'X-SyncHub-Timestamp': timestamp, 'X-SyncHub-Signature': signature(timestamp, signed.body) });
    assert.match(signed.options.headers['X-SyncHub-Signature'], /^sha256=[0-9a-f]{64}$/);
    // The headers are added to the pinned, redirect-free request, not instead of it.
    assert.equal(signed.options.maxRedirects, 0);
    assert.equal(signed.options.proxy, false);
    assert.ok(signed.options.httpsAgent instanceof HttpsAgent);

    // The test alert of a destination is signed the same way.
    const from = f.calls.length;
    assert.deepEqual(await f.service.sendTestAlert('signed'), { success: true });
    assert.deepEqual(await f.service.sendTestAlert('plain'), { success: true });
    const signedTest = to('signed', from);
    assert.equal(typeof signedTest.body, 'string');
    assert.equal(signedTest.body, JSON.stringify({ event: 'test_notification', message: 'Test notification sent successfully from Jira ⟷ Freshworks Sync Hub!', timestamp: JSON.parse(signedTest.body).timestamp }));
    const testTimestamp = signedTest.options.headers['X-SyncHub-Timestamp'];
    assert.match(testTimestamp, /^\d+$/);
    assert.deepEqual(signedTest.options.headers, { 'Content-Type': 'application/json', 'X-SyncHub-Timestamp': testTimestamp, 'X-SyncHub-Signature': signature(testTimestamp, signedTest.body) });
    const plainTest = to('plain', from);
    assert.equal(plainTest.body.event, 'test_notification');
    assert.equal('headers' in plainTest.options, false);
  } finally {
    if (priorCustom === undefined) delete process.env.ALLOW_CUSTOM_PROVIDER_HOSTS;
    else process.env.ALLOW_CUSTOM_PROVIDER_HOSTS = priorCustom;
  }
});

test('only the generic webhook is signed: another channel that carries a signing secret sends its usual request', async () => {
  for (const channel of ['SLACK', 'TEAMS', 'TEAMS_WORKFLOW', 'DISCORD', 'OPSGENIE']) {
    const f = fanout({ d: { channel, signingSecret: SECRET, ...(channel === 'OPSGENIE' && { webhookUrl: '', apiKey: 'opsgenie-key-1234' }) } });
    assert.equal(await f.service.sendFailureAlert(failure), true, channel);
    await tick();
    assert.deepEqual(await f.service.sendTestAlert('d'), { success: true }, channel);
    assert.equal(f.calls.length, 2, channel);
    for (const { body, options } of f.calls) {
      assert.equal(typeof body, 'object', channel);
      // Opsgenie keeps its own header; no channel gets the signature headers.
      assert.deepEqual(options.headers, channel === 'OPSGENIE' ? { Authorization: 'GenieKey opsgenie-key-1234' } : undefined, channel);
    }
  }
});

test('a signed generic webhook sends over HTTP exactly the bytes that were signed', { timeout: 10_000 }, async () => {
  const priorCustom = process.env.ALLOW_CUSTOM_PROVIDER_HOSTS;
  process.env.ALLOW_CUSTOM_PROVIDER_HOSTS = 'true';
  let receive!: (request: { method?: string; url?: string; headers: IncomingHttpHeaders; raw: Buffer }) => void;
  const received = new Promise<Parameters<typeof receive>[0]>(resolve => { receive = resolve; });
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      response.writeHead(200).end();
      receive({ method: request.method, url: request.url, headers: request.headers, raw: Buffer.concat(chunks) });
    });
  });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const db: any = { getNotifications: () => ([{ id: 'd1', name: 'T', createdAt: '', updatedAt: '', enabled: true, channel: 'GENERIC_WEBHOOK', webhookUrl: `http://127.0.0.1:${port}/hook`, signingSecret: SECRET, notifyOnFailure: true, notifyOnPermanentFailOnly: true }]) };
    // No post stub: axios serialises and sends the request.
    assert.equal(await new AlertService(db).sendFailureAlert(failure), true);
    // Bounded: a request that never arrives must fail here, so the finally below still closes the server.
    const { method, url, headers, raw } = await Promise.race([received, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the webhook request was not received')), 5_000).unref())]);

    assert.equal(method, 'POST');
    assert.equal(url, '/hook');
    assert.equal(headers['content-type'], 'application/json');
    assert.equal(headers['content-length'], String(raw.length));
    // The receiver's check, over the raw bytes it read (the payload is not ASCII only).
    const timestamp = String(headers['x-synchub-timestamp']);
    assert.match(timestamp, /^\d+$/);
    assert.ok(Math.abs(Date.now() / 1000 - Number(timestamp)) < 300, timestamp);
    assert.equal(headers['x-synchub-signature'], signature(timestamp, raw));
    const payload = JSON.parse(raw.toString('utf8'));
    assert.match(payload.timestamp, ISO_TIME);
    assert.deepEqual(payload, genericPayload(payload.timestamp));
    assert.ok(raw.length > raw.toString('utf8').length, 'the body has multi-byte characters');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    if (priorCustom === undefined) delete process.env.ALLOW_CUSTOM_PROVIDER_HOSTS;
    else process.env.ALLOW_CUSTOM_PROVIDER_HOSTS = priorCustom;
  }
});
