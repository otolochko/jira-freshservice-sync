import test from 'node:test';
import assert from 'node:assert/strict';
import { fieldScenario, runFieldScenario, UnsupportedFieldCheck } from './live-field-checks.mjs';

const rule = { direction: 'BIDIRECTIONAL', conflictResolution: 'LAST_WINS', fieldMappings: [], statusMappings: [
  { jiraStatus: 'Open', freshStatus: '2' }, { jiraStatus: 'Pending', freshStatus: '3' },
  { jiraStatus: 'Other', freshStatus: '3' }, { jiraStatus: 'Done', freshStatus: '4', direction: 'JIRA_TO_FRESH' }
] };

test('effective rows respect direction, first match, numeric Fresh values and ownership', () => {
  assert.deepEqual(fieldScenario(rule, 'status', 'FRESH_TO_JIRA'), [
    { source: 2, target: 'Open' }, { source: 3, target: 'Pending' }
  ]);
  assert.throws(() => fieldScenario({ ...rule, conflictResolution: 'JIRA_WINS' }, 'status', 'FRESH_TO_JIRA'), UnsupportedFieldCheck);
  assert.throws(() => fieldScenario({ ...rule, fieldMappings: [{ jiraField: 'fields.status', syncOnUpdate: false }] }, 'status', 'FRESH_TO_JIRA'), UnsupportedFieldCheck);
  for (const freshStatus of ['', null, 'bad', 0, 2.5]) {
    assert.throws(() => fieldScenario({ ...rule, statusMappings: [...rule.statusMappings, { jiraStatus: 'Invalid', freshStatus }] }, 'status', 'JIRA_TO_FRESH'), UnsupportedFieldCheck);
  }
});

test('a failed sync cannot be counted as a passed mapping and preserves completed steps', async () => {
  let source = 'Open', target = 2;
  const mappings = [{ source: 'Pending', target: 3 }, { source: 'Done', target: 4 }];
  const steps = [];
  const failures = await runFieldScenario({ mappings, readSource: async () => source, readTarget: async () => target,
    writeSource: async value => { source = value; },
    sync: async () => { if (source === 'Done') throw Object.assign(new Error('Queue job failed'), { code: 'JOB_FAILED' }); target = 3; },
    waitSource: async (value, read) => assert.equal(await read(), value),
    waitMapped: async (value, expected, readSource, readTarget) => { assert.equal(await readSource(), value); assert.equal(await readTarget(), expected); },
    record: step => { if (!steps.includes(step)) steps.push(step); } });
  assert.equal(failures.length, 1);
  assert.equal(steps[0].status, 'passed');
  assert.equal(steps[1].status, 'failed');
  assert.equal(steps[1].reason, 'JOB_FAILED');
});

test('cycles away from matching source or target and verifies source and target on each sync', async () => {
  let source = 2, target = 'Open'; const writes = [], observations = [], steps = [];
  const mappings = fieldScenario(rule, 'status', 'FRESH_TO_JIRA');
  const failures = await runFieldScenario({ mappings, readSource: async () => source, readTarget: async () => target,
    writeSource: async value => { writes.push(value); source = value; },
    sync: async () => { target = mappings.find(m => m.source === source).target; },
    waitSource: async (value, read) => assert.equal(await read(), value),
    waitMapped: async (value, expected, readSource, readTarget) => { observations.push([await readSource(), await readTarget()]); assert.equal(await readSource(), value); assert.equal(await readTarget(), expected); },
    record: step => { if (!steps.includes(step)) steps.push(step); } });
  assert.deepEqual(failures, []); assert.deepEqual(writes, [3, 2, 3]);
  assert.deepEqual(observations, [[3, 'Pending'], [2, 'Open'], [3, 'Pending']]);
  assert.deepEqual(steps.map(s => [s.phase, s.status]), [['setup', 'passed'], ['mapping', 'passed'], ['mapping', 'passed']]);
});

test('unreachable workflow records unsupported and still attempts other mappings', async () => {
  let source = 'Open', target = 2; const steps = [];
  const mappings = [{ source: 'Pending', target: 3 }, { source: 'Resolved', target: 4 }, { source: 'Open', target: 2 }];
  const failures = await runFieldScenario({ mappings, readSource: async () => source, readTarget: async () => target,
    writeSource: async value => { if (value === 'Resolved') throw new UnsupportedFieldCheck('Jira status is unreachable'); source = value; },
    sync: async () => { target = mappings.find(m => m.source === source).target; },
    waitSource: async (value, read) => assert.equal(await read(), value),
    waitMapped: async (value, expected, readSource, readTarget) => { assert.equal(await readSource(), value); assert.equal(await readTarget(), expected); },
    record: step => { if (!steps.includes(step)) steps.push(step); } });
  assert.equal(failures.length, 1); assert.equal(failures[0].status, 'unsupported');
  assert.match(failures[0].reason, /unreachable/); assert.equal(steps.at(-1).status, 'passed');
});

test('cancellation stops mapping iteration before further provider writes', async () => {
  let cancelled = false;
  const writes = [];
  await assert.rejects(runFieldScenario({ mappings: [{ source: 'High', target: 3 }, { source: 'Low', target: 1 }],
    readSource: async () => 'Medium', readTarget: async () => 2,
    writeSource: async value => { writes.push(value); cancelled = true; },
    sync: async () => {}, waitSource: async () => { throw new Error('Interrupted'); }, waitMapped: async () => {}, record: () => {},
    checkAbort: () => { if (cancelled) throw new Error('Interrupted'); },
  }), /Interrupted/);
  assert.deepEqual(writes, ['High']);
});
