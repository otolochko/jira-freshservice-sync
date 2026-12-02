import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeFreshPayload } from '../services/freshservice/freshPayload.js';
import { FreshClient } from '../services/freshservice/freshClient.js';

test('Freshworks numeric fields accept mapping strings and formatted labelled IDs without altering custom fields', () => {
  const custom = { external_id: '00042' };
  const original = { group_id: 'Application (ID: 52000095855)', requester_id: '42', status: '2',
    priority: 3, responder_id: null, department_id: '', custom_fields: custom, category: 'Hardware' };
  assert.deepEqual(normalizeFreshPayload(original), { ...original, group_id: 52000095855, requester_id: 42,
    status: 2, department_id: null });
  assert.equal(original.group_id, 'Application (ID: 52000095855)');
  for (const group_id of ['not-an-id', -1, 1.5, '9007199254740992']) {
    assert.throws(() => normalizeFreshPayload({ group_id }), /requires a positive integer/);
  }
});

test('Fresh client normalizes create and update payloads before the provider request', async () => {
  const client = new FreshClient({ platform: 'freshservice', domain: 'example.invalid', apiKey: 'dummy', serviceAgentId: 7 });
  const writes: any[] = [];
  (client as any).client = {
    post: async (_: string, payload: any) => { writes.push(payload); return { data: { ticket: { id: 1 } } }; },
    put: async (_: string, payload: any) => { writes.push(payload); return { data: { ticket: { id: 1 } } }; }
  };
  await client.createTicket({ subject: 'test', description: 'test', standardFields: { group_id: '42' } });
  await client.updateTicket(1, { group_id: 'Group (ID: 43)' });
  assert.equal(writes[0].group_id, 42);
  assert.equal(writes[1].group_id, 43);
  await assert.rejects(client.updateTicket(1, { group_id: 'invalid' }), /requires a positive integer/);
  assert.equal(writes.length, 2);
});
