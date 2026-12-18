import test from 'node:test';
import assert from 'node:assert/strict';
import { FreshClient, assertFreshTicketTypeCanCreate } from '../services/freshservice/freshClient.js';
import { normalizeFreshPayload } from '../services/freshservice/freshPayload.js';
import { mapCustomFieldsFreshToJira, mapCustomFieldsJiraToFresh } from '../services/sync/fieldMappers.js';

function client(platform: 'freshservice' | 'freshdesk') {
  return new FreshClient({ platform, domain: 'example.invalid', apiKey: 'test', serviceAgentId: 7 });
}

test('Freshworks creation puts mapped standard fields at top level and keeps custom fields nested', async () => {
  const fresh = client('freshservice');
  let payload: any;
  (fresh as any).client = { post: async (_url: string, body: any) => { payload = body; return { data: { ticket: { id: 1 } } }; } };
  await fresh.createTicket({ subject: 'Summary', description: 'Body', ticketType: 'Incident', status: 2, priority: 2,
    groupId: 2, standardFields: { group_id: 3, department_id: 4, responder_id: 5, requester_id: 6, category: 'Hardware', sub_category: 'Laptop', item_category: 'Screen' }, customFields: { asset_code: 'A' } });
  assert.equal(payload.group_id, 3);
  assert.equal(payload.department_id, 4);
  assert.equal(payload.responder_id, 5);
  assert.equal(payload.requester_id, 6);
  assert.equal(payload.email, undefined);
  assert.equal(payload.category, 'Hardware');
  assert.equal(payload.sub_category, 'Laptop');
  assert.equal(payload.item_category, 'Screen');
  assert.deepEqual(payload.custom_fields, { asset_code: 'A' });
  assert.equal(payload.type, undefined);
});

test('Freshdesk creation passes type and invalid Freshservice type fails before request', async () => {
  let called = 0, body: any;
  const desk = client('freshdesk');
  (desk as any).client = { post: async (_url: string, payload: any) => { called++; body = payload; return { data: { id: 1 } }; } };
  await desk.createTicket({ subject: 'S', description: 'D', ticketType: 'Problem' });
  assert.equal(body.type, 'Problem');
  const service = client('freshservice');
  (service as any).client = { post: async () => { called++; throw new Error('unexpected request'); } };
  await assert.rejects(service.createTicket({ subject: 'S', description: 'D', ticketType: 'Service Request' }), /catalog item/);
  assert.throws(() => assertFreshTicketTypeCanCreate('freshservice', 'Service Request'), /catalog item/);
  assert.equal(called, 1);
  await desk.createTicket({ subject: 'S', description: 'D', standardFields: { type: 'Question' } });
  assert.equal(body.type, 'Question'); // without a rule type the mapped one is sent
  await assert.rejects(desk.createTicket({ subject: 'S', description: 'D', ticketType: 'Problem', standardFields: { type: 'Incident' } }), /conflicts/);
});

test('field mapper separates standard and explicit custom fields and honors direction and lifecycle', () => {
  const rule = { fieldMappings: [
    { jiraField: 'fields.customfield_1.value', freshField: 'group_id', direction: 'JIRA_TO_FRESH' },
    { jiraField: 'customfield_2', freshField: 'category', direction: 'BIDIRECTIONAL' },
    { jiraField: 'customfield_2', freshField: 'custom_fields.category', direction: 'BIDIRECTIONAL' },
    { jiraField: 'missing', freshField: 'requester_id', direction: 'BIDIRECTIONAL', defaultValueOnCreate: '17', syncOnUpdate: false },
    { jiraField: 'customfield_2', freshField: 'department_id', direction: 'FRESH_TO_JIRA' },
    { jiraField: 'customfield_2', freshField: 'responder_id', direction: 'BIDIRECTIONAL', syncOnCreate: false },
    { jiraField: 'customfield_3', freshField: 'cf_cost', direction: 'BIDIRECTIONAL' }
  ] } as any;
  const fields = { customfield_1: { value: 23 }, customfield_2: 'Hardware', customfield_3: 0 };
  const created = mapCustomFieldsJiraToFresh(rule, fields, true);
  assert.deepEqual(created.standard, { group_id: 23, category: 'Hardware', requester_id: '17' });
  assert.deepEqual(created.custom, { category: 'Hardware', cf_cost: 0 });
  const updated = mapCustomFieldsJiraToFresh(rule, fields, false);
  assert.deepEqual(updated.standard, { group_id: 23, category: 'Hardware', responder_id: 'Hardware' });
});

test('Freshworks updates preserve standard top-level fields', async () => {
  const fresh = client('freshservice');
  let body: any;
  (fresh as any).client = { put: async (_url: string, payload: any) => { body = payload; return { data: { ticket: { id: 1 } } }; } };
  await fresh.updateTicket(1, { group_id: 3, department_id: 4, category: 'Hardware', requester_id: 6, customFields: { asset: 'A' } });
  assert.deepEqual(body, { group_id: 3, department_id: 4, category: 'Hardware', requester_id: 6, custom_fields: { asset: 'A' } });
});

test('created tickets are raised by the service agent unless a requester is mapped', async () => {
  const bodies: any[] = [];
  const stub = { post: async (_url: string, payload: any) => { bodies.push(payload); return { data: { ticket: { id: 1 } } }; } };
  const service = client('freshservice');
  (service as any).client = stub;
  await service.createTicket({ subject: 'S', description: 'D' });
  await service.createTicket({ subject: 'S', description: 'D', standardFields: { requester_id: 6 } });
  await service.createTicket({ subject: 'S', description: 'D', email: 'mapped@example.com' });
  assert.deepEqual(bodies.map(body => [body.requester_id, body.email]), [[7, undefined], [6, undefined], [undefined, 'mapped@example.com']]);

  const unconfigured = new FreshClient({ platform: 'freshservice', domain: 'example.invalid', apiKey: 'test' });
  (unconfigured as any).client = stub;
  await assert.rejects(unconfigured.createTicket({ subject: 'S', description: 'D' }), (error: any) => error.status === 400 && /service agent ID/.test(error.message));
  assert.equal(bodies.length, 3);
});

test('a group mapping with ids in its option rows writes the id and reads it back as the Jira option, fallbacks included', () => {
  const rule = { fieldMappings: [{ jiraField: 'customfield_1', freshField: 'group_id', direction: 'BIDIRECTIONAL', defaultValueOnCreate: 'Support Team B',
    emptyFallback: 'Support Team B', valueMapping: [{ from: 'Support Team A', to: 'Support Team A (ID: 101)' }, { from: 'Support Team B', to: 'Support Team B (ID: 102)' }] }] } as any;
  const written = (value: unknown) => normalizeFreshPayload(mapCustomFieldsJiraToFresh(rule, { customfield_1: value } as any, true).standard);
  assert.deepEqual(written({ value: 'Support Team A' }), { group_id: 101 });
  assert.deepEqual(written(null), { group_id: 102 });
  assert.deepEqual(mapCustomFieldsFreshToJira(rule, { group_id: 101 } as any).custom, { customfield_1: 'Support Team A' });
  assert.deepEqual(mapCustomFieldsFreshToJira(rule, { group_id: null } as any).custom, { customfield_1: 'Support Team B' });
});

for (const { field, name, id } of [{ field: 'status', name: 'On hold', id: 6 }, { field: 'priority', name: 'Urgent', id: 4 }, { field: 'urgency', name: 'High', id: 3 }, { field: 'impact', name: 'High', id: 3 },
  { field: 'source', name: 'Phone', id: 3 }, { field: 'product_id', name: 'Example', id: 10000021184 }]) {
  test(`a ${field} mapping with codes in its option rows writes the code and reads it back as the Jira option`, () => {
    const rule = (to: string) => ({ fieldMappings: [{ jiraField: 'customfield_1', freshField: field, direction: 'BIDIRECTIONAL', defaultValueOnCreate: name,
      valueMapping: [{ from: name, to }] }] }) as any;
    const written = (to: string, value: unknown) => normalizeFreshPayload(mapCustomFieldsJiraToFresh(rule(to), { customfield_1: value } as any, true).standard);
    const coded = `${name} (ID: ${id})`;
    assert.deepEqual(written(coded, { value: name }), { [field]: id });
    assert.deepEqual(written(coded, null), { [field]: id }, 'the default value passes through the row');
    assert.deepEqual(mapCustomFieldsFreshToJira(rule(coded), { [field]: id } as any).custom, { customfield_1: name });
    // What the rule editor saved before JFSHD-198 and warns about now.
    assert.throws(() => written(name, { value: name }), /requires a positive integer ID or code/);
    assert.deepEqual(mapCustomFieldsFreshToJira(rule(name), { [field]: id } as any).custom, { customfield_1: id });
  });
}
