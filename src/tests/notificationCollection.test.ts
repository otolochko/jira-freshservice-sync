import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { AppDatabase } from '../db/database.js';
import { AlertService } from '../services/notifications/alertService.js';
import { apiRoutes } from '../routes/api.js';

const config = { enabled: true, channel: 'GENERIC_WEBHOOK' as const, webhookUrl: 'https://hooks.example.com/secret-one', notifyOnFailure: true, notifyOnPermanentFailOnly: true };
const details = { title: 'Failure', message: 'Failed', error: 'Unavailable', entityKey: 'ABC-1', permanent: true };
const tick = () => new Promise(resolve => setImmediate(resolve));
const resolvePublic = async () => [{ address: '93.184.216.34', family: 4 as const }];

test('legacy singleton migrates once, survives encrypted reopen, and last delete stays empty', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alert-collection-'));
  const file = path.join(dir, 'sync.db');
  let db = new AppDatabase(file, { encryptionKey: 'test-collection-key' });
  try {
    db.setSetting('notification_config', { ...config, enabled: false });
    const record = db.getNotifications()[0];
    assert.equal(record.enabled, false);
    assert.match(record.id, /^[a-f0-9-]{36}$/);
    assert.deepEqual(db.getNotifications(), [record]);
    db.close();
    db = new AppDatabase(file, { encryptionKey: 'test-collection-key' });
    assert.deepEqual(db.getNotifications(), [record]);
    assert.equal(db.deleteNotification(record.id), true);
    db.close();
    db = new AppDatabase(file, { encryptionKey: 'test-collection-key' });
    assert.deepEqual(db.getNotifications(), []);
    assert.ok(!fs.readFileSync(file).includes(Buffer.from(config.webhookUrl)));
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('empty legacy defaults create no record; legacy wrappers only edit the first destination', () => {
  const db = new AppDatabase(':memory:');
  try {
    db.setSetting('notification_config', { ...config, webhookUrl: '' });
    assert.deepEqual(db.getNotifications(), []);
    const first = db.createNotification({ ...config, name: 'First' });
    const second = db.createNotification({ ...config, name: 'Second', webhookUrl: 'https://hooks.example.com/two' });
    db.setNotificationConfig({ ...config, enabled: false });
    assert.equal(db.getNotifications()[0].id, first.id);
    assert.equal(db.getNotifications()[0].name, 'First');
    assert.deepEqual(db.getNotifications()[1], second);
    assert.deepEqual(db.getNotificationConfig(), { ...config, enabled: false });
  } finally { db.close(); }
});

test('collection API validates, redacts, preserves selected blank URL and targets disabled test destination', async () => {
  const previous = process.env.MANAGEMENT_API_TOKEN;
  process.env.MANAGEMENT_API_TOKEN = 'collection-api-token';
  const db = new AppDatabase(':memory:');
  const urls: string[] = [];
  let shouldFailPost = false;
  const service = new AlertService(db, {
    resolve: resolvePublic,
    post: async (url: string) => {
      if (shouldFailPost) throw new Error('secret-two https://hooks.example.com/secret-two');
      urls.push(url);
      return { status: 200 };
    }
  });
  const app = Fastify();
  const headers = { authorization: 'Bearer collection-api-token' };
  try {
    await app.register(apiRoutes, { prefix: '/api', db, alertService: service, migrationEngine: {} as any, syncEngine: {} as any });
    const request = (method: 'POST' | 'PUT' | 'GET' | 'DELETE', url: string, payload?: any) => app.inject({ method, url: '/api' + url, headers, payload });
    assert.equal((await app.inject({ method: 'GET', url: '/api/notifications' })).statusCode, 401);
    assert.equal((await request('POST', '/notifications', { ...config, name: ' ' })).statusCode, 400);
    assert.equal((await request('POST', '/notifications', { ...config, name: 'Bad', enabled: 'false' })).statusCode, 400);
    assert.equal((await request('POST', '/notifications', { ...config, name: 'Bad', webhookUrl: 'http://localhost/hook' })).statusCode, 400);
    assert.equal((await request('POST', '/notifications', { ...config, name: 'Bad', enabled: false, webhookUrl: '' })).statusCode, 400);
    const created = await request('POST', '/notifications', { ...config, name: ' First ' });
    assert.equal(created.statusCode, 201);
    assert.ok(!created.body.includes('secret-one'));
    const first = created.json();
    assert.equal(first.name, 'First');
    assert.equal(first.webhookUrl, '');
    assert.equal(first.webhookConfigured, true);
    const second = (await request('POST', '/notifications', { ...config, name: 'Second', enabled: false, webhookUrl: 'https://hooks.example.com/secret-two' })).json();
    const updated = await request('PUT', `/notifications/${second.id}`, { ...config, name: 'Changed', enabled: false, notifyOnFailure: false, notifyOnPermanentFailOnly: false, webhookUrl: '' });
    assert.equal(updated.statusCode, 200);
    assert.equal(updated.json().createdAt, second.createdAt);
    assert.equal(db.getNotification(second.id)!.webhookUrl, 'https://hooks.example.com/secret-two');
    assert.equal(db.getNotification(second.id)!.notifyOnFailure, false);
    assert.equal(db.getNotification(second.id)!.notifyOnPermanentFailOnly, false);
    assert.equal((await request('POST', `/notifications/${second.id}/test`)).json().success, true);
    assert.deepEqual(urls, ['https://hooks.example.com/secret-two']);
    const list = await request('GET', '/notifications');
    assert.equal(list.json().notifications.length, 2);
    const legacySave = await request('POST', '/settings/notifications', { ...config, enabled: false, webhookUrl: '' });
    assert.equal(legacySave.statusCode, 200);
    assert.equal(db.getNotification(first.id)!.name, 'First');
    assert.equal(db.getNotification(first.id)!.enabled, false);
    assert.equal(db.getNotification(second.id)!.name, 'Changed');
    assert.equal(db.getNotifications().length, 2);
    assert.ok(!list.body.includes('secret-two'));
    assert.equal((await request('DELETE', `/notifications/${first.id}`)).statusCode, 200);
    for (const method of ['GET', 'DELETE', 'PUT'] as const) {
      assert.equal((await request(method, `/notifications/${first.id}`, method === 'PUT' ? { ...config, name: 'Unknown' } : undefined)).statusCode, 404);
    }
    assert.equal((await request('POST', `/notifications/${first.id}/test`)).statusCode, 404);
    assert.equal((await request('POST', '/notifications/test')).json().success, true);
    shouldFailPost = true;
    const failed = await request('POST', `/notifications/${second.id}/test`);
    assert.equal(failed.json().success, false);
    assert.ok(!failed.body.includes('secret-two'));
  } finally {
    await app.close(); db.close();
    if (previous === undefined) delete process.env.MANAGEMENT_API_TOKEN;
    else process.env.MANAGEMENT_API_TOKEN = previous;
  }
});

test('fanout isolates failures and filters, deduplicates independently and resets edited/deleted state', async () => {
  const db = new AppDatabase(':memory:');
  const first = db.createNotification({ ...config, name: 'Broken' });
  const second = db.createNotification({ ...config, name: 'Healthy', webhookUrl: 'https://hooks.example.com/two' });
  db.createNotification({ ...config, name: 'Disabled', enabled: false });
  db.createNotification({ ...config, name: 'Filtered', notifyOnFailure: false });
  const urls: string[] = [];
  const service = new AlertService(db, {
    resolve: resolvePublic,
    post: async (url: string) => { urls.push(url); if (url === first.webhookUrl) throw new Error('secret'); return { status: 200 }; }
  });
  try {
    assert.equal(await service.sendFailureAlert({ ...details, permanent: false }), false);
    assert.equal(await service.sendFailureAlert(details), true);
    await tick();
    assert.deepEqual(urls, [first.webhookUrl, second.webhookUrl]);
    assert.equal(await service.sendFailureAlert(details), true);
    await tick();
    assert.deepEqual(urls, [first.webhookUrl, second.webhookUrl, first.webhookUrl]);
    db.updateNotification(second.id, { ...config, name: 'Edited', webhookUrl: second.webhookUrl, notifyOnPermanentFailOnly: false });
    assert.equal(await service.sendFailureAlert({ ...details, permanent: false }), true);
    await tick();
    assert.equal(urls.at(-1), second.webhookUrl);
    db.deleteNotification(first.id);
    service.refreshDestinations();
    assert.equal((service as any).destinations.has(first.id), false);
  } finally { db.close(); }
});

test('each destination has its own ten-alert budget, including newly added destinations', async () => {
  const db = new AppDatabase(':memory:');
  db.createNotification({ ...config, name: 'First' });
  const urls: string[] = [];
  const service = new AlertService(db, {
    resolve: resolvePublic,
    post: async (url: string) => { urls.push(url); return { status: 200 }; }
  });
  try {
    for (let index = 0; index < 10; index++) assert.equal(await service.sendFailureAlert({ ...details, entityKey: String(index) }), true);
    assert.equal(await service.sendFailureAlert({ ...details, entityKey: 'over' }), false);
    const second = db.createNotification({ ...config, name: 'Second', webhookUrl: 'https://hooks.example.com/two' });
    for (let index = 0; index < 10; index++) assert.equal(await service.sendFailureAlert({ ...details, entityKey: 'new' + index }), true);
    await tick();
    assert.equal(urls.length, 20);
    assert.equal(urls.filter(url => url === second.webhookUrl).length, 10);
    assert.equal(await service.sendFailureAlert({ ...details, entityKey: 'over-again' }), false);
  } finally { db.close(); }
});
