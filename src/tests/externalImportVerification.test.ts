import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { importExternalConfig } from '../services/migration/externalConfigImporter.js';
import { mapCustomFieldsJiraToFresh, mapCustomFieldsFreshToJira } from '../services/sync/fieldMappers.js';
import { AppDatabase } from '../db/database.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

test('External config importer and SyncEngine field mapping', async (t) => {

  const jsonPath = [
    path.resolve(process.cwd(), 'src/fixtures/external_config_demo.json'),
    path.resolve(__dirname, '../fixtures/external_config_demo.json'),
    path.resolve(__dirname, '../../src/fixtures/external_config_demo.json')
  ].find(p => fs.existsSync(p));
  assert.ok(jsonPath, 'Demo config JSON fixture not found in src/fixtures');

  const rawJson = fs.readFileSync(jsonPath, 'utf8');
  const configData = JSON.parse(rawJson);

  const rules = importExternalConfig(configData);

  // 1. Assert rules count and high-level configuration
  assert.strictEqual(rules.length, 2, 'Should import exactly 2 integration rules');

  const [rule0, rule1] = rules;

  // Rule 0: Incident
  assert.strictEqual(rule0.jiraProjectKey, 'DEMO', 'Rule 0 project key should be DEMO');
  assert.strictEqual(rule0.jiraIssueType, '[System] Incident', 'Rule 0 issue type');
  assert.strictEqual(rule0.freshTicketType, 'Incident', 'Rule 0 ticket type');
  assert.strictEqual(rule0.direction, 'BIDIRECTIONAL', 'Rule 0 direction');
  assert.strictEqual(rule0.enabled, false, 'Imported rules are created disabled');
  assert.strictEqual(rule0.syncComments, true, 'Rule 0 syncComments');
  assert.strictEqual(rule0.syncAttachments, true, 'Rule 0 syncAttachments');
  assert.strictEqual(rule0.syncOnlyPublicAttachments, true, 'Rule 0 syncOnlyPublicAttachments');
  assert.strictEqual(rule0.jiraCustomFieldForTicketId, 'customfield_10185', 'Rule 0 ticket ID field');
  assert.strictEqual(rule0.freshCustomFieldForIssueKey, 'thirdparty_ticket_id', 'Rule 0 issue key field');

  // Rule 1: Service Request
  assert.strictEqual(rule1.jiraProjectKey, 'DEMO', 'Rule 1 project key should be DEMO');
  assert.strictEqual(rule1.jiraIssueType, '[System] Service request', 'Rule 1 issue type');
  assert.strictEqual(rule1.freshTicketType, 'Service Request', 'Rule 1 ticket type');
  assert.strictEqual(rule1.direction, 'BIDIRECTIONAL', 'Rule 1 direction');
  assert.strictEqual(rule1.jiraCustomFieldForTicketId, 'customfield_10185', 'Rule 1 ticket ID field');
  assert.strictEqual(rule1.freshCustomFieldForIssueKey, 'thirdparty_ticket_id', 'Rule 1 issue key field');

  // 2. Assert status transition mappings
  // Rule 0 has 4 status mappings: Open (2), Resolved (4), Pending Third-Party (6, default), Closed (5)
  assert.strictEqual(rule0.statusMappings.length, 4, 'Rule 0 status mappings count');
  const r0Pending = rule0.statusMappings.find(s => s.jiraStatus === 'Pending Third-Party');
  assert.ok(r0Pending, 'Rule 0 should contain Pending Third-Party status');
  assert.strictEqual(r0Pending?.freshStatus, 6, 'Pending Third-Party freshStatus should be 6');
  assert.strictEqual(r0Pending?.isCreationDefault, true, 'Pending Third-Party should be isCreationDefault in Rule 0');

  // Rule 1 has 5 status mappings: Open (2, default), Resolved (4), Pending Third-Party (6), Closed (5), Pending (3)
  assert.strictEqual(rule1.statusMappings.length, 5, 'Rule 1 status mappings count');
  const r1Open = rule1.statusMappings.find(s => s.jiraStatus === 'Open');
  assert.ok(r1Open, 'Rule 1 should contain Open status');
  assert.strictEqual(r1Open?.freshStatus, 2, 'Open freshStatus should be 2');
  assert.strictEqual(r1Open?.isCreationDefault, true, 'Open should be isCreationDefault in Rule 1');

  // 3. Assert priority mappings
  assert.strictEqual(rule0.priorityMappings.length, 4, 'Rule 0 priority mappings count');
  const lowP = rule0.priorityMappings.find(p => p.jiraPriority === 'Low');
  const medP = rule0.priorityMappings.find(p => p.jiraPriority === 'Medium');
  const highP = rule0.priorityMappings.find(p => p.jiraPriority === 'High');
  const urgentP = rule0.priorityMappings.find(p => p.jiraPriority === 'Highest');

  assert.strictEqual(lowP?.freshPriority, 1);
  assert.strictEqual(medP?.freshPriority, 2);
  assert.strictEqual(highP?.freshPriority, 3);
  assert.strictEqual(urgentP?.freshPriority, 4);

  // 4. Assert user mappings & fallback
  assert.strictEqual(rule0.userSync.userMappings.length, 4, 'Rule 0 user mappings count');
  const user1 = rule0.userSync.userMappings.find(u => u.jiraAccountId === '61dc00000000000000000001');
  assert.ok(user1, 'Should find user Alex Rivera');
  assert.strictEqual(user1?.freshUserId, 10000000001);

  assert.strictEqual(rule0.userSync.fallbackJiraAccountId, '712020:00000000-0000-4000-8000-000000000099');
  assert.strictEqual(rule0.userSync.fallbackFreshUserId, 10000000099);
  assert.strictEqual(rule0.userSync.autoMapByEmail, false, 'Imported rules do not auto-assign by e-mail');

  // 5. Assert field mappings
  assert.ok(rule0.fieldMappings.length >= 5, 'Rule 0 field mappings count');

  const catMapping = rule0.fieldMappings.find(f => f.jiraField === 'customfield_10191');
  assert.ok(catMapping, 'Category field mapping should exist');
  assert.strictEqual(catMapping?.freshField, 'category');
  assert.strictEqual(catMapping?.direction, 'FRESH_TO_JIRA');
  assert.strictEqual(catMapping?.syncOnCreate, true);
  assert.strictEqual(catMapping?.syncOnUpdate, true);
  assert.strictEqual(catMapping?.valueMapping?.length, 4, 'Category should have 4 valueMappings');

  const groupMapping = rule0.fieldMappings.find(f => f.jiraField === 'customfield_10180');
  assert.ok(groupMapping, 'Group field mapping should exist');
  assert.strictEqual(groupMapping?.freshField, 'group_id');
  assert.strictEqual(groupMapping?.valueMapping?.length, 19, 'Group should have 19 valueMappings');

  const r1CatMapping = rule1.fieldMappings.find(f => f.jiraField === 'customfield_10191');
  assert.ok(r1CatMapping, 'Rule 1 Category field mapping should exist');
  assert.strictEqual(r1CatMapping?.emptyFallback, '10279', 'Rule 1 Category emptyFallback');

  // 6. Test SyncEngine Field Mapping & Matching with Imported Rules
  const db = new AppDatabase(':memory:');
  t.after(() => db.close());

  // Test Jira to Fresh mapping on Rule 0:
  // Note: Category in config is ToLeft (FRESH_TO_JIRA), so customfield_10180 (Group) and title/description are synced.
  const j2fMapped = mapCustomFieldsJiraToFresh(rule0, {
    summary: 'Incident Issue',
    description: 'Issue description',
    customfield_10180: '10257',
    customfield_10179: '10256'
  }, true);

  assert.strictEqual(j2fMapped.subject, 'Incident Issue');
  assert.strictEqual(j2fMapped.standard['group_id'], '52000117366');
  assert.strictEqual(j2fMapped.custom['thirdparty_vendor'], 'Acme Vendor');

  // Test bidirectional mapping with category value mapping (supporting ID and label matching in Jira -> Fresh)
  const bidiCategoryRule = {
    ...rule0,
    fieldMappings: rule0.fieldMappings.map(f =>
      f.jiraField === 'customfield_10191' ? { ...f, direction: 'BIDIRECTIONAL' as const } : f
    )
  };

  const j2fCatIdMapped = mapCustomFieldsJiraToFresh(bidiCategoryRule, {
    customfield_10191: '10279'
  }, false);
  assert.strictEqual(j2fCatIdMapped.standard['category'], 'Application (ID: 52000095855)');

  const j2fCatNameMapped = mapCustomFieldsJiraToFresh(bidiCategoryRule, {
    customfield_10191: 'Application'
  }, false);
  assert.strictEqual(j2fCatNameMapped.standard['category'], 'Application (ID: 52000095855)');

  // Test Fresh to Jira mapping with full string "Application (ID: 52000095855)" -> "10279"
  const f2jMapped = mapCustomFieldsFreshToJira(rule0, {
    subject: 'Fresh Ticket',
    custom_fields: {
      category: 'Application (ID: 52000095855)',
      group_id: '52000117366'
    }
  }, false);

  assert.strictEqual(f2jMapped.summary, 'Fresh Ticket');
  assert.strictEqual(f2jMapped.custom['customfield_10191'], '10279');
  assert.strictEqual(f2jMapped.custom['customfield_10180'], '10257');

  // Test Fresh to Jira matching by label "Application" -> "10279"
  const f2jLabelMapped = mapCustomFieldsFreshToJira(rule0, {
    custom_fields: {
      category: 'Application'
    }
  }, false);
  assert.strictEqual(f2jLabelMapped.custom['customfield_10191'], '10279');

  // Test Fresh to Jira matching by extracted ID "52000095855" -> "10279"
  const f2jIdMapped = mapCustomFieldsFreshToJira(rule0, {
    custom_fields: {
      category: '52000095855'
    }
  }, false);
  assert.strictEqual(f2jIdMapped.custom['customfield_10191'], '10279');

  // Test emptyFallback on Rule 1 (Category has emptyFallback '10279')
  const f2jEmptyFallback = mapCustomFieldsFreshToJira(rule1, {
    custom_fields: {
      category: ''
    }
  }, false);
  assert.strictEqual(f2jEmptyFallback.custom['customfield_10191'], '10279');

  // Test syncOnCreate and syncOnUpdate flags
  const testRule = {
    ...rule0,
    fieldMappings: [
      {
        jiraField: 'customfield_test',
        freshField: 'test_field',
        direction: 'BIDIRECTIONAL' as const,
        syncOnCreate: false,
        syncOnUpdate: true
      },
      {
        jiraField: 'customfield_test2',
        freshField: 'test_field2',
        direction: 'BIDIRECTIONAL' as const,
        syncOnCreate: true,
        syncOnUpdate: false
      }
    ]
  };

  const createFields = mapCustomFieldsJiraToFresh(testRule, {
    customfield_test: 'A',
    customfield_test2: 'B'
  }, true);
  assert.strictEqual(createFields.custom['test_field'], undefined, 'syncOnCreate=false should skip on create');
  assert.strictEqual(createFields.custom['test_field2'], 'B', 'syncOnCreate=true should sync on create');

  const updateFields = mapCustomFieldsJiraToFresh(testRule, {
    customfield_test: 'A',
    customfield_test2: 'B'
  }, false);
  assert.strictEqual(updateFields.custom['test_field'], 'A', 'syncOnUpdate=true should sync on update');
  assert.strictEqual(updateFields.custom['test_field2'], undefined, 'syncOnUpdate=false should skip on update');

  // Test defaultValueOnCreate: applied on create, not overwriting on update
  const defaultValRule = {
    ...rule0,
    fieldMappings: [
      {
        jiraField: 'customfield_default',
        freshField: 'default_field',
        direction: 'BIDIRECTIONAL' as const,
        defaultValueOnCreate: 'DEFAULT_VAL',
        emptyFallback: 'EMPTY_VAL'
      }
    ]
  };

  const createWithDefault = mapCustomFieldsJiraToFresh(defaultValRule, {}, true);
  assert.strictEqual(createWithDefault.custom['default_field'], 'DEFAULT_VAL', 'defaultValueOnCreate used on create when empty');

  const updateWithEmpty = mapCustomFieldsJiraToFresh(defaultValRule, {}, false);
  assert.strictEqual(updateWithEmpty.custom['default_field'], 'EMPTY_VAL', 'emptyFallback used on update when empty');
});

test('External config importer handles coercion edge cases, user mapping fallbacks, type cap and non-object types', () => {
  const minimal = (types: any[]) => ({
    triggers: { left: { configuration: { project: { key: 'PROJ' } } } },
    types
  });

  const [rule] = importExternalConfig(minimal([{
    direction: 'Both',
    left: { name: 'Task' },
    right: { name: 'Incident' },
    statusTransitionConfiguration: {
      groups: [
        { leftValue: 'Blank', rightValue: '   ' },
        { leftValue: 'Arr', rightValue: [] },
        { leftValue: 'Inf', rightValue: 'Infinity' },
        { leftValue: 'NegInf', rightValue: '-Infinity' },
        { leftValue: 'Trimmed', rightValue: ' 6 ' }
      ]
    },
    propertiesConfiguration: {
      properties: [{
        left: { id: 'reporter', internalType: 'User' },
        right: { id: 'requester' },
        groups: [
          {
            leftValue: '',
            rightValue: '',
            valueMappings: [{ left: { value: 'acc-fallback', name: 'Alice' }, right: { value: '42', name: 'Alice F' } }]
          },
          {
            leftValue: '   ',
            rightValue: '   ',
            valueMappings: [{ left: { value: 'acc-ws', name: 'Bob' }, right: { value: 99, name: 'Bob F' } }]
          }
        ]
      }]
    }
  }]));

  assert.deepStrictEqual(
    rule.statusMappings.map(m => [m.jiraStatus, m.freshStatus]),
    [['Inf', 'Infinity'], ['NegInf', '-Infinity'], ['Trimmed', 6]]
  );
  assert.deepStrictEqual(
    rule.userSync.userMappings.map(m => [m.jiraAccountId, m.freshUserId]),
    [['acc-fallback', 42], ['acc-ws', 99]]
  );

  assert.throws(
    () => importExternalConfig(minimal(Array.from({ length: 201 }, () => ({ left: { name: 'Task' }, right: { name: 'Incident' } })))),
    /at most 200/i
  );
  for (const badType of [null, 123, 'Task', []]) {
    assert.throws(
      () => importExternalConfig(minimal([badType])),
      /each type entry must be an object/i
    );
  }
});

test('External config importer maps the added filter operators', () => {
  const op = (operator: string, value?: unknown) => ({ field: { id: 'labels' }, operator, ...(value === undefined ? {} : { value }) });
  const [rule] = importExternalConfig({
    triggers: { left: {
      configuration: { project: { key: 'PROJ' } },
      itemsFilters: { filters: [op('not contains', 'x'), op('is empty'), op('Is Not Empty'), op('in', ['a', 'b']), op('IN', 'c,d')] }
    } },
    types: [{ direction: 'Both', left: { name: 'Task' }, right: { name: 'Incident' } }]
  });
  const all = (rule.triggerFilters!.jiraFilters as any).all;
  assert.deepStrictEqual(all.map((c: any) => [c.operator, c.value]), [
    ['NOT_CONTAINS', 'x'], ['IS_EMPTY', ''], ['IS_NOT_EMPTY', ''], ['IN', 'a,b'], ['IN', 'c,d']
  ]);
});
