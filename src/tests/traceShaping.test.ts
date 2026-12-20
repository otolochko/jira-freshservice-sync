import test from 'node:test';
import assert from 'node:assert/strict';
import { shapeJiraFields, shapeJiraFieldValue, type JiraFieldMeta, type JiraFieldMetaMap } from '../services/sync/jiraFieldShaping.js';
import { extractIdAndLabel } from '../services/sync/fieldMappers.js';
import { JiraClient } from '../services/jira/jiraClient.js';
import { runTraced, type FinishedTrace, type TraceSink } from '../services/trace/traceContext.js';
import type { IntegrationRule, TraceLine } from '../types/index.js';

/** Jira field shaping and Jira client metadata, transition and marker lines in debug traces (JFSHD-212, §48). */

function collector() {
  const traces: FinishedTrace[] = [];
  const sink: TraceSink = { write: trace => { traces.push(trace); } };
  return { traces, sink };
}
const linesOf = (trace: FinishedTrace): TraceLine[] => JSON.parse(trace.body) as TraceLine[];

/** Runs `fn` in a trace session (SUCCESS keeps every line) and returns its lines without the summary. */
async function traced<T>(fn: () => Promise<T> | T): Promise<{ lines: TraceLine[]; result: T }> {
  const { traces, sink } = collector();
  const result = await runTraced(sink, { kind: 'RUN', runId: 'r1' }, async () => fn());
  assert.equal(traces.length, 1);
  return { lines: linesOf(traces[0]).filter(line => !line.msg.startsWith('Summary')), result };
}

const integration = { userSync: { autoMapByEmail: false, userMappings: [] } } as unknown as IntegrationRule;
const client = () => new JiraClient({ baseUrl: 'https://example.invalid', email: 'test', apiToken: 'test' });

const OPTIONS = [
  { id: '10', value: 'Gold' },
  { id: '11', name: 'Silver' },
  { id: '12', value: 'Bronze', disabled: true },
  { id: '13', value: 'Platinum' },
  { id: '14', value: '10' }
];
const META: JiraFieldMetaMap = {
  customfield_10: { schema: { type: 'option', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select' }, allowedValues: OPTIONS },
  customfield_20: { schema: { type: 'number' } },
  customfield_30: { name: 'No schema' },
  customfield_40: { schema: { type: 'array', items: 'option' }, allowedValues: OPTIONS }
};

test('shapeJiraFields writes one line per field: the match, a skip, no schema, not on the screen', async () => {
  const { lines, result } = await traced(() => shapeJiraFields({
    customfield_10: 'gold', customfield_20: 'abc', customfield_30: 'x', customfield_99: 'y'
  }, META, integration));
  assert.deepEqual(result.fields, { customfield_10: { id: '10' }, customfield_30: 'x', customfield_99: 'y' });
  assert.deepEqual(result.skipped, [{ field: 'customfield_20', reason: '"abc" is not a number' }]);
  assert.deepEqual(lines.map(line => [line.level, line.msg]), [
    ['DEBUG', 'Allowed value matched by value: option id "10"'],
    ['DEBUG', 'Jira field customfield_10 (option): "gold" → {"id":"10"}'],
    ['DEBUG', 'Jira field customfield_20 (number): skipped: "abc" is not a number'],
    ['DEBUG', 'Jira field customfield_30: no schema in the screen metadata, sent as mapped'],
    ['DEBUG', 'Jira field customfield_99: not on the screen metadata, sent as mapped']
  ]);
  assert.deepEqual(lines[1].data, {
    field: 'customfield_10', schema: { type: 'option', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select' },
    allowedValues: 5, value: 'gold', shaped: { id: '10' }
  });
  assert.deepEqual(lines[2].data, { field: 'customfield_20', schema: { type: 'number' }, allowedValues: 0, value: 'abc', skip: '"abc" is not a number' });
});

test('an allowed value is matched by labelled id, id, value or name, and a disabled option is named', async () => {
  // The line names the option by its id only: it does not know its field, so it cannot tell a credential name.
  const cases: Array<[unknown, string]> = [
    ['Anything (ID: 13)', 'Allowed value matched by labelled id: option id "13"'],
    ['10', 'Allowed value matched by id: option id "10"'],
    [{ id: '11' }, 'Allowed value matched by id: option id "11"'],
    ['PLATINUM', 'Allowed value matched by value: option id "13"'],
    ['silver', 'Allowed value matched by name: option id "11"'],
    ['bronze', 'Allowed value matches only a disabled option (id "12")']
  ];
  for (const [value, msg] of cases) {
    const { lines } = await traced(() => shapeJiraFields({ customfield_10: value }, META, integration));
    assert.equal(lines[0].msg, msg, JSON.stringify(value));
    assert.ok(!('value' in (lines[0].data as object)), 'the allowed-value line carries no record value');
  }
  const { lines } = await traced(() => shapeJiraFields({ customfield_10: 'bronze' }, META, integration));
  assert.equal(lines[1].msg, 'Jira field customfield_10 (option): skipped: "bronze" is a disabled option');
  const list = await traced(() => shapeJiraFields({ customfield_40: ['gold', 'silver'] }, META, integration));
  assert.deepEqual(list.lines.map(line => line.msg), [
    'Allowed value matched by value: option id "10"',
    'Allowed value matched by name: option id "11"',
    'Jira field customfield_40 (array of option): ["gold","silver"] → [{"id":"10"},{"id":"11"}]'
  ]);
});

test('a Jira field mapped from a credential-named Freshworks field shows its values, also in a skip reason, as [redacted]', async () => {
  const secretRule = { ...integration, fieldMappings: [
    { jiraField: 'customfield_20', freshField: 'cf_temporary_password', direction: 'FRESH_TO_JIRA' },
    { jiraField: 'customfield_30', freshField: 'cf_api_token', direction: 'FRESH_TO_JIRA' },
    { jiraField: 'customfield_10', freshField: 'cf_client_secret', direction: 'FRESH_TO_JIRA' }
  ] } as unknown as IntegrationRule;
  const { lines, result } = await traced(() => shapeJiraFields({ customfield_20: 'Hunter2', customfield_30: 'Hunter2-b', customfield_10: 'gold' }, META, secretRule));
  assert.deepEqual(result.skipped, [{ field: 'customfield_20', reason: '"Hunter2" is not a number' }], 'the reason itself is unchanged');
  assert.doesNotMatch(JSON.stringify(lines), /hunter2|gold/i);
  assert.deepEqual(lines.map(line => line.msg), [
    'Jira field customfield_20 (number): skipped: "[redacted]" is not a number',
    'Jira field customfield_30: no schema in the screen metadata, sent as mapped',
    'Allowed value matched by value: option id "10"',
    'Jira field customfield_10 (option): "[redacted]" → "[redacted]"'
  ]);
  assert.deepEqual([lines[0].data, lines[1].data], [
    { field: 'customfield_20', schema: { type: 'number' }, allowedValues: 0, value: '[redacted]', skip: '"[redacted]" is not a number' },
    { field: 'customfield_30', value: '[redacted]' }
  ]);
});

test('without screen metadata one line names the fields sent as mapped, and nothing is written without a session', async () => {
  const { lines, result } = await traced(() => shapeJiraFields({ customfield_10: 'gold', customfield_20: 'abc' }, undefined, integration));
  assert.deepEqual(result, { fields: { customfield_10: 'gold', customfield_20: 'abc' }, skipped: [] });
  assert.deepEqual(lines.map(line => [line.level, line.msg]), [['DEBUG', 'No Jira screen metadata: 2 fields sent as mapped']]);
  assert.deepEqual(lines[0].data, { fields: ['customfield_10', 'customfield_20'] });
  assert.deepEqual(shapeJiraFields({ customfield_10: 'gold' }, META, integration).fields, { customfield_10: { id: '10' } });
});

/** The allowed-value search and reference shape before JFSHD-212, copied verbatim. */
function referenceFindAllowed(allowed: any[], value: unknown): any | undefined {
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    value = record.id ?? record.value ?? record.name;
  }
  const text = String(value ?? '').trim();
  const parsed = extractIdAndLabel(text);
  const same = (candidate: unknown, wanted: string | undefined) =>
    wanted !== undefined && candidate != null && String(candidate).trim().toLowerCase() === wanted.toLowerCase();
  return (parsed.id && allowed.find(option => same(option?.id, parsed.id)))
    || allowed.find(option => same(option?.id, text))
    || allowed.find(option => same(option?.value, parsed.label ?? text) || same(option?.name, parsed.label ?? text));
}
const quoted = (value: unknown): string => JSON.stringify(typeof value === 'string' ? value : String(value));
function referenceReference(meta: JiraFieldMeta, value: unknown): unknown {
  const allowed = meta.allowedValues!;
  const match = referenceFindAllowed(allowed.filter(option => option?.disabled !== true), value);
  if (!match) return { skip: referenceFindAllowed(allowed, value) ? `${quoted(value)} is a disabled option` : `${quoted(value)} is not an allowed value` };
  return { value: match.id != null ? { id: String(match.id) } : match.value != null ? { value: match.value } : { name: match.name } };
}

test('the allowed-value search finds what it found before, with and without a session', async () => {
  const lists: any[][] = [
    OPTIONS,
    [{ id: '1', value: 'A', name: 'B' }, { id: '2', value: 'B' }, { id: 'a', value: '1' }],
    [{ value: 'NoId' }, { name: 'OnlyName' }, null, 'raw', { id: 0, value: 'Zero' }, { id: '5 ', value: ' Spaced ' }],
    [{ id: '7', value: 'X (ID: 8)' }, { id: '8', value: 'Y', disabled: true }, { id: '9', value: 'y' }]
  ];
  const values: unknown[] = ['gold', 'Gold (ID: 10)', 'x (ID: 99)', '10', ' 11 ', 'silver', 'bronze', 'B', '1', 'a', 'NoId', 'onlyname',
    'Zero', '0', 'spaced', '5', 'X (ID: 8)', 'y', '(ID: 8)', { id: '2' }, { value: 'b' }, { name: 'OnlyName' }, { id: null, value: 'A' }, 42, true, 'missing'];
  for (const allowedValues of lists) {
    const meta: JiraFieldMeta = { schema: { type: 'option' }, allowedValues };
    for (const value of values) {
      const expected = referenceReference(meta, value);
      assert.deepEqual(shapeJiraFieldValue(meta, value, integration), expected, `${JSON.stringify(value)} in ${JSON.stringify(allowedValues)}`);
      const { result } = await traced(() => shapeJiraFieldValue(meta, value, integration));
      assert.deepEqual(result, expected);
    }
  }
});

test('getEditMeta traces a read, a cache hit and an unreadable screen; the validation names kept and dropped fields', async t => {
  const jira = client();
  let now = 5_000_000;
  t.mock.method(Date, 'now', () => now);
  (jira as any).client = { get: async () => ({ data: { fields: { customfield_1: {}, customfield_2: {} } } }) };
  const read = await traced(() => jira.getEditMeta('P-1'));
  assert.deepEqual(read.lines.map(line => [line.level, line.msg]), [['DEBUG', 'Jira edit screen metadata of P-1 read: 2 fields']]);
  now += 42_000;
  const hit = await traced(() => jira.getEditMeta('P-1'));
  assert.deepEqual(hit.lines.map(line => line.msg), ['Jira edit screen metadata of P-1 from the cache (age 42 s, 2 fields)']);

  const validated = await traced(() => jira.validateFieldsAgainstEditMeta('P-1', { summary: 'S', customfield_1: 'a', customfield_3: 'b' }));
  assert.deepEqual(validated.result.droppedFields, ['customfield_3']);
  assert.deepEqual(validated.lines.map(line => [line.level, line.msg]), [
    ['DEBUG', 'Jira edit screen metadata of P-1 from the cache (age 42 s, 2 fields)'],
    ['DEBUG', 'Edit screen validation of P-1: kept ["summary","customfield_1"], dropped ["customfield_3"]']
  ]);

  (jira as any).client = { get: async () => { throw Object.assign(new Error('https://example.invalid/rest/api/3/issue/P-2/editmeta failed'), { response: { status: 403 } }); } };
  const failed = await traced(() => jira.validateFieldsAgainstEditMeta('P-2', { customfield_3: 'b' }));
  assert.deepEqual(failed.result, { validFields: { customfield_3: 'b' }, droppedFields: [] });
  assert.deepEqual(failed.lines.map(line => [line.level, line.msg]), [
    ['WARN', 'Jira edit screen metadata of P-2 could not be read (HTTP 403): mapped values are sent without shaping and the edit-screen validation accepts every field'],
    ['DEBUG', 'Edit screen validation of P-2 skipped: no edit screen metadata']
  ]);
  (jira as any).client = { get: async () => { throw Object.assign(new Error('socket'), { code: 'ECONNRESET' }); } };
  const reset = await traced(() => jira.getEditMeta('P-3'));
  assert.match(reset.lines[0].msg, /could not be read \(ECONNRESET\)/);

  (jira as any).client = { get: async () => { throw { response: { status: 429 } }; } };
  const { traces, sink } = collector();
  await assert.rejects(runTraced(sink, { kind: 'RUN', runId: 'r1' }, () => jira.getEditMeta('P-4')), (err: any) => err.response?.status === 429);
  assert.equal(linesOf(traces[0]).some(line => /edit screen metadata/.test(line.msg)), false, 'a rate limit is no unreadable screen');
});

test('getCreateFieldMeta traces a read, a cache hit, a missing issue type and an unreadable screen', async t => {
  const jira = client();
  let now = 9_000_000;
  t.mock.method(Date, 'now', () => now);
  (jira as any).client = {
    get: async (url: string) => url.endsWith('/issuetypes')
      ? { data: { issueTypes: [{ id: '3', name: 'Task' }], isLast: true } }
      : { data: { fields: [{ fieldId: 'summary', name: 'Summary', schema: { type: 'string' } }], isLast: true } }
  };
  const read = await traced(() => jira.getCreateFieldMeta('P', 'Task'));
  assert.deepEqual(read.lines.map(line => [line.level, line.msg]), [['DEBUG', 'Jira create screen metadata of P/Task read: 1 fields']]);
  now += 3_000;
  const hit = await traced(() => jira.getCreateFieldMeta('P', 'task'));
  assert.deepEqual(hit.lines.map(line => line.msg), ['Jira create screen metadata of P/task from the cache (age 3 s, 1 fields)']);

  const missing = await traced(() => jira.getCreateFieldMeta('P', 'Bug'));
  assert.equal(missing.result, undefined);
  assert.equal(missing.lines[0].level, 'WARN');
  assert.match(missing.lines[0].msg, /^Jira create screen of P\/Bug: issue type not found/);
  assert.deepEqual(missing.lines[0].data, { issueTypes: ['Task'] });

  (jira as any).client = { get: async () => { throw { response: { status: 404 } }; } };
  const failed = await traced(() => jira.getCreateFieldMeta('Q', 'Task'));
  assert.equal(failed.result, undefined);
  assert.deepEqual(failed.lines.map(line => [line.level, line.msg]), [['WARN', 'Jira create screen metadata of Q/Task could not be read (HTTP 404): mapped values are sent without shaping']]);
});

test('transitionIssueToStatus names the available transitions and the one it chose, or that none leads there', async () => {
  const jira = client();
  const posted: string[] = [];
  (jira as any).client = {
    get: async () => ({ data: { transitions: [
      { id: '1', name: 'Done', to: { name: 'Cancelled' } },
      { id: '31', name: 'Resolve', to: { name: 'Done' } },
      { id: '3', name: 'Reopen Only', to: { name: 'Open' } }
    ] } }),
    post: async (_url: string, body: any) => { posted.push(body.transition.id); }
  };
  const byStatus = await traced(() => jira.transitionIssueToStatus('P-1', 'Done'));
  assert.equal(byStatus.result, true);
  assert.deepEqual(byStatus.lines.map(line => [line.level, line.msg]), [
    ['DEBUG', 'Available transitions of P-1'],
    ['INFO', 'Transition of P-1 to "Done": chose #31 "Resolve" (by destination status)']
  ]);
  assert.deepEqual(byStatus.lines[0].data, [{ id: '1', name: 'Done', to: 'Cancelled' }, { id: '31', name: 'Resolve', to: 'Done' }, { id: '3', name: 'Reopen Only', to: 'Open' }]);
  const byName = await traced(() => jira.transitionIssueToStatus('P-1', 'reopen only'));
  assert.equal(byName.lines[1].msg, 'Transition of P-1 to "reopen only": chose #3 "Reopen Only" (by transition name)');
  const none = await traced(() => jira.transitionIssueToStatus('P-1', 'Closed'));
  assert.equal(none.result, false);
  assert.equal(none.lines[1].msg, 'Transition of P-1 to "Closed": no transition leads there');
  assert.equal(none.lines[1].level, 'INFO');
  assert.deepEqual(posted, ['31', '3']);
});

test('findCreationMarker names its matches and pages, never the descriptions it read', async () => {
  const jira = client();
  const marker = `syncintent${'a1b2c3d4'.repeat(4)}`;
  const pages = [
    { issues: [{ id: '1', key: 'P-1', fields: { description: 'unrelated secret body' } }], nextPageToken: 't1', isLast: false },
    { issues: [{ id: '2', key: 'P-2', fields: { description: `created [${marker}]` } }], isLast: true }
  ];
  let call = 0;
  (jira as any).client = { post: async () => ({ data: pages[call++] }) };
  const { lines, result } = await traced(() => jira.findCreationMarker(marker));
  assert.deepEqual(result, [{ id: '2', key: 'P-2' }]);
  const line = lines.find(l => l.msg.startsWith('Jira creation marker search'))!;
  assert.equal(line.level, 'INFO');
  assert.equal(line.msg, `Jira creation marker search for ${marker}: 1 matches ["P-2"] in 2 pages`);
  assert.deepEqual(line.data, { marker, matches: 1, keys: ['P-2'], pages: 2 });
  assert.equal(lines.some(l => JSON.stringify(l).includes('unrelated secret body')), false);
});
