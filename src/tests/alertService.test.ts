import test from 'node:test';
import assert from 'node:assert/strict';
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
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
