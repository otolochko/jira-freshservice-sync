import test from 'node:test';
import assert from 'node:assert/strict';
import { importExternalConfig, externalConfigWarnings } from '../services/migration/externalConfigImporter.js';

function config(type: Record<string, any> = {}, projectKey: string | null = 'PROJ'): any {
  return {
    triggers: { left: { configuration: { project: { key: projectKey } } } },
    types: [{ direction: 'Both', left: { name: 'Task' }, right: { name: 'Incident' }, ...type }]
  };
}

const group = (leftValue: string, rightValue: unknown, leftName = leftValue) => ({
  leftValue, rightValue, valueMappings: [{ left: { name: leftName, value: leftValue } }]
});

test('status and priority groups with blank, null or boolean Fresh values are skipped', () => {
  const [rule] = importExternalConfig(config({
    statusTransitionConfiguration: { groups: [
      group('Open', ''), group('Closed', null), group('Done', false), group('Blocked', undefined),
      group('', 5, ''), group('Ready', '0'), group('Review', 'pending')
    ] },
    propertiesConfiguration: { properties: [{
      left: { id: 'priority' }, right: { id: 'priority' },
      groups: [group('High', ''), group('Low', null), group('Mid', true), group('Urgent', 4)]
    }] }
  }));
  assert.deepEqual(rule.statusMappings.map(m => [m.jiraStatus, m.freshStatus]), [['Ready', 0], ['Review', 'pending']]);
  assert.deepEqual(rule.priorityMappings.map(m => [m.jiraPriority, m.freshPriority]), [['Urgent', 4]]);
});

test('user mappings and fallback accept only positive integer Fresh ids', () => {
  const [rule] = importExternalConfig(config({
    propertiesConfiguration: { properties: [{
      left: { id: 'reporter', internalType: 'User' }, right: { id: 'requester' },
      groups: [group('acc-1', ''), group('acc-2', null), group('acc-3', 0), group('acc-4', 'abc'), group('acc-5', 7)],
      defaults: { left: { value: 'acc-fallback' }, right: { value: '' } }
    }] }
  }));
  assert.deepEqual(rule.userSync.userMappings.map(m => [m.jiraAccountId, m.freshUserId]), [['acc-5', 7]]);
  assert.equal(rule.userSync.fallbackFreshUserId, undefined);

  const [withFallback] = importExternalConfig(config({
    propertiesConfiguration: { properties: [{
      left: { id: 'reporter', internalType: 'User' }, right: { id: 'requester' }, groups: [],
      defaults: { right: { value: '42' } }
    }] }
  }));
  assert.equal(withFallback.userSync.fallbackFreshUserId, 42);
});

const ticketIdProp = { left: { id: 'customfield_777', name: 'Linked ID' }, right: { id: 'x' } };

test('ticket id detection uses a word-boundary match and no hard-coded tenant field', () => {
  const link = (postCreate: string, properties: any[] = [ticketIdProp]) =>
    importExternalConfig(config({
      advancedConfiguration: { postCreate: { left: postCreate } },
      propertiesConfiguration: { properties }
    }))[0].jiraCustomFieldForTicketId;

  assert.equal(link(JSON.stringify({ customfield_5: 'Valid width' })), undefined);
  assert.equal(link(JSON.stringify({ customfield_5: 'ticket id' })), 'customfield_5');
  assert.equal(link(JSON.stringify({ customfield_5: '${right.id}' })), 'customfield_5');
  assert.equal(link(JSON.stringify({ 'Linked ID': '${right.id}' })), 'customfield_777');
});

test('non-JSON postCreate falls back to a "ticket id" named property, never a hard-coded field', () => {
  const link = (properties: any[]) =>
    importExternalConfig(config({
      advancedConfiguration: { postCreate: { left: 'Set Freshservice Ticket ID' } },
      propertiesConfiguration: { properties }
    }))[0].jiraCustomFieldForTicketId;
  assert.equal(link([]), undefined);
  assert.equal(link([{ left: { id: 'customfield_901', name: 'Freshservice ticket ID' }, right: { id: 'y' } }]), 'customfield_901');
});

test('missing project key or Jira issue type is rejected', () => {
  assert.throws(() => importExternalConfig(config({}, '')), /Jira project key is missing/);
  assert.throws(() => importExternalConfig(config({}, null)), /Jira project key is missing/);
  assert.throws(() => importExternalConfig(config({ left: { name: '' } })), /a type has no Jira issue type/);
  assert.throws(() => importExternalConfig(config({ left: undefined })), /a type has no Jira issue type/);
});

test('field mappings with an empty Jira or Fresh field name are skipped', () => {
  const [rule] = importExternalConfig(config({
    propertiesConfiguration: { properties: [
      { left: { id: '' }, right: { id: 'category' } },
      { left: { id: 'customfield_1' }, right: { id: '' } },
      { left: { id: 'customfield_2' }, right: { id: 'department' } }
    ] }
  }));
  assert.deepEqual(rule.fieldMappings.map(m => [m.jiraField, m.freshField]), [['customfield_2', 'department']]);
});

test('imported rules are created disabled regardless of the source status', () => {
  for (const status of [undefined, 'Enabled', 'Disabled']) {
    assert.equal(importExternalConfig(config({ status }))[0].enabled, false);
  }
});

test('externalConfigWarnings flags a non-empty Freshworks trigger query and the rule carries no filterFreshCondition', () => {
  const withQuery = (query: unknown) => ({ ...config(), triggers: { left: { configuration: { project: { key: 'PROJ' } } }, right: { configuration: { query } } } });
  const warnings = externalConfigWarnings(withQuery('  priority:>1  '));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /"priority:>1" was not imported/);
  assert.match(externalConfigWarnings(withQuery('x'.repeat(500)))[0], /"x{200}\.\.\."/);
  for (const q of ['', '   ', undefined, null, 5]) assert.deepEqual(externalConfigWarnings(withQuery(q)), [], String(q));
  assert.deepEqual(externalConfigWarnings(config()), []);
  assert.deepEqual(externalConfigWarnings(null), []);
  const [rule] = importExternalConfig(withQuery('priority:>1'));
  assert.equal('filterFreshCondition' in rule, false);
});
