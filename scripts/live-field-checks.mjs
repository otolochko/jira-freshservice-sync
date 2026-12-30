/** Exercise configured mappings against real providers, with injectable operations for tests. */
export class UnsupportedFieldCheck extends Error {}
const equal = (a, b) => typeof a === 'number' || typeof b === 'number'
  ? Number(a) === Number(b) : String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();

export function fieldScenario(rule, field, direction) {
  if (rule.direction === (direction === 'JIRA_TO_FRESH' ? 'FRESH_TO_JIRA' : 'JIRA_TO_FRESH') ||
      rule.conflictResolution === (direction === 'JIRA_TO_FRESH' ? 'FRESH_WINS' : 'JIRA_WINS')) {
    throw new UnsupportedFieldCheck('Rule direction or conflict authority prevents this scenario');
  }
  // Explicit field mappings own the field and can override these dedicated mapping rows.
  if ((rule.fieldMappings || []).some(m => direction === 'JIRA_TO_FRESH'
    ? String(m.freshField).trim().toLowerCase() === field
    : String(m.jiraField).replace(/^fields\./, '').split('.')[0].toLowerCase() === field)) {
    throw new UnsupportedFieldCheck('Explicit field mapping owns this field; dedicated mappings cannot be verified safely');
  }
  const rows = rule[`${field}Mappings`] || [];
  const jiraKey = field === 'status' ? 'jiraStatus' : 'jiraPriority';
  const freshKey = field === 'status' ? 'freshStatus' : 'freshPriority';
  const seen = [];
  const mappings = [];
  for (const row of rows) {
    if (row.direction === (direction === 'JIRA_TO_FRESH' ? 'FRESH_TO_JIRA' : 'JIRA_TO_FRESH')) continue;
    const source = direction === 'JIRA_TO_FRESH' ? row[jiraKey] : Number(row[freshKey]);
    const target = direction === 'JIRA_TO_FRESH' ? Number(row[freshKey]) : row[jiraKey];
    if (source == null || target == null || !String(row[jiraKey] || '').trim() ||
        row[freshKey] == null || String(row[freshKey]).trim() === '' || !Number.isSafeInteger(Number(row[freshKey])) || Number(row[freshKey]) <= 0) {
      throw new UnsupportedFieldCheck('A configured mapping has an invalid Jira name or Freshworks option ID');
    }
    if (seen.some(value => equal(value, source))) continue; // Engine uses first matching row.
    seen.push(source); mappings.push({ source, target });
  }
  if (!mappings.length) throw new UnsupportedFieldCheck('No effective configured mappings for this direction');
  return mappings;
}

/** Each completed mapping requires an observed source change and a stable source with mapped target. */
export async function runFieldScenario({ mappings, readSource, readTarget, writeSource, sync, waitSource, waitMapped, record, checkAbort = () => {} }) {
  const failures = [];
  const attempt = async (mapping, setup = false) => {
    checkAbort();
    const step = { source: mapping.source, target: mapping.target, phase: setup ? 'setup' : 'mapping', status: 'running' };
    record(step);
    try {
      const before = await readSource();
      if (equal(before, mapping.source)) throw new UnsupportedFieldCheck('Source already has this value');
      checkAbort();
      await writeSource(mapping.source);
      await waitSource(mapping.source, readSource);
      await sync();
      await waitMapped(mapping.source, mapping.target, readSource, readTarget);
      step.status = 'passed';
    } catch (error) {
      step.status = error instanceof UnsupportedFieldCheck ? 'unsupported' : 'failed';
      step.reason = error instanceof UnsupportedFieldCheck ? error.message : (error.code || 'Provider or verification error');
      failures.push(step);
      record(step);
      checkAbort();
    }
    record(step);
    return step.status === 'passed';
  };
  for (const mapping of mappings) {
    checkAbort();
    const source = await readSource(), target = await readTarget();
    if (equal(source, mapping.source) || equal(target, mapping.target)) {
      let changed = false;
      for (const alternate of mappings) {
        if (equal(alternate.source, source) || equal(alternate.target, mapping.target)) continue;
        if (await attempt(alternate, true)) { changed = true; break; }
      }
      if (!changed) {
        const step = { ...mapping, phase: 'mapping', status: 'unsupported', reason: 'No viable alternate mapping to avoid a no-op' };
        failures.push(step); record(step); continue;
      }
    }
    await attempt(mapping);
  }
  return failures;
}

/** Jira field types of the typed custom field checks (JFSHD-106); each has the check `fresh_custom_<type>_to_jira`. */
export const customFieldTypes = ['option', 'multiselect', 'textarea', 'number', 'date', 'datetime', 'user', 'labels'];
export const customFieldChecks = customFieldTypes.map(type => `fresh_custom_${type}_to_jira`);
/** The check of a field mapping row with a condition (JFSHD-95). */
export const conditionCheck = 'fresh_condition_switch_to_jira';

/** The check type of a Jira field from its editmeta schema; undefined for a type these checks do not cover. */
function customFieldType(jiraField, meta) {
  const { type, items, custom = '' } = meta?.schema || {};
  if (type === 'option') return 'option';
  if (type === 'array' && items === 'option') return 'multiselect';
  if (type === 'string' && String(custom).endsWith(':textarea')) return 'textarea';
  if (type === 'array' && items === 'string' && (jiraField === 'labels' || String(custom).endsWith(':labels'))) return 'labels';
  if (['number', 'date', 'datetime', 'user'].includes(type)) return type;
  return undefined;
}

/** Plain text of an ADF document: blocks and hard breaks become line breaks. */
const adfText = node => !node || typeof node !== 'object' ? (typeof node === 'string' ? node : '')
  : node.type === 'text' ? node.text || '' : node.type === 'hardBreak' ? '\n'
    : (node.content || []).map(adfText).join(['doc', 'bulletList', 'orderedList', 'listItem', 'blockquote', 'panel'].includes(node.type) ? '\n' : '');
/** Text compared line by line: line endings, edge spaces and empty lines do not count. */
const lines = text => String(text ?? '').replace(/\r\n?/g, '\n').split('\n').map(line => line.trim()).filter(Boolean).join('\n');
/** A ticket text that may be HTML or plain, as text lines. */
const htmlLines = value => lines(String(value ?? '').replace(/<br\s*\/?>|<\/(p|div|li)>/gi, '\n').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' '));
const sortedList = values => (Array.isArray(values) ? values : values == null || values === '' ? [] : [values]).map(String).sort().join(',');
const numberOrNull = value => value == null || value === '' ? null : Number(value);
/** A Jira datetime (`+0000`, `Z` or `+02:00`) as an ISO instant, so the offset Jira answers with does not count. */
const instant = value => {
  if (!value) return '';
  const time = Date.parse(String(value).replace(/([+-]\d\d)(\d\d)$/, '$1:$2'));
  return Number.isFinite(time) ? new Date(time).toISOString() : String(value);
};
/** Normalized value of a Freshworks field and of a Jira field per type, compared by the field scenario. */
const normalizers = {
  option: { fresh: value => String(value ?? ''), jira: value => value?.value ?? '' },
  multiselect: { fresh: sortedList, jira: value => sortedList((value || []).map(option => option?.value)) },
  textarea: { fresh: lines, jira: value => lines(adfText(value)) },
  number: { fresh: numberOrNull, jira: numberOrNull },
  date: { fresh: value => String(value ?? '').slice(0, 10), jira: value => String(value ?? '') },
  datetime: { fresh: value => String(value ?? '').slice(0, 10), jira: instant },
  user: { fresh: numberOrNull, jira: value => value?.accountId ?? '' },
  labels: { fresh: sortedList, jira: sortedList }
};

/** Fields named by the trigger filters that apply to an existing pair (all and synced items). */
function filteredFields(scope) {
  const nodes = !scope ? [] : Array.isArray(scope) ? scope : [...(scope.all || []), ...(scope.synced || [])];
  const names = [];
  const walk = node => Array.isArray(node?.conditions) ? node.conditions.forEach(walk) : names.push(String(node?.field || ''));
  nodes.forEach(walk);
  return names.map(name => name.replace(/^(fields|custom_fields)\./i, '').toLowerCase());
}

/**
 * Typed custom field scenarios (JFSHD-106) of a rule against the Jira edit screen `editmeta` of the test issue: the
 * Freshworks -> Jira field mappings on for update whose Jira target is a `customfield_*` or `labels`, classified by
 * the field schema. A runnable entry has `type`, `check`, the Freshworks write (`freshUpdate`), the normalizers
 * `readFresh(ticket)` / `readJira(fields)`, `mappings` ({ source: Freshworks value, target: normalized Jira value })
 * for runFieldScenario and the `echoFields` ({ jira, fresh }) a later run must not list. Other entries carry `reason`; an entry without
 * `jiraField` applies to every type, one without `type` names a field type these checks do not cover. `classifyFreshField` is the engine's (dist/services/sync/fieldMapping.js).
 */
export function customFieldScenarios(rule, editmeta, { prefix = 'live-test', now = new Date(), classifyFreshField }) {
  if (rule.direction === 'JIRA_TO_FRESH' || rule.conflictResolution === 'JIRA_WINS') {
    return [{ reason: 'Rule direction or conflict authority prevents Freshworks -> Jira updates' }];
  }
  if (!editmeta || !Object.keys(editmeta).length) return [{ reason: 'Jira edit screen metadata of the test issue could not be read' }];
  const rows = (rule.fieldMappings || []).map(mapping => ({ mapping, jiraField: String(mapping.jiraField || '').replace(/^fields\./, '') }))
    .filter(({ mapping, jiraField }) => (/^customfield_\d+$/.test(jiraField) || jiraField === 'labels') && mapping.direction !== 'JIRA_TO_FRESH'
      && mapping.syncOnUpdate !== false && jiraField !== rule.jiraCustomFieldForTicketId);
  const jiraFiltered = filteredFields(rule.triggerFilters?.jiraFilters);
  const freshFiltered = filteredFields(rule.triggerFilters?.freshFilters);
  const tag = String(prefix).toLowerCase().replace(/[^a-z0-9-]+/g, '-');
  const day = offset => new Date(now.getTime() - offset * 86400000).toISOString().slice(0, 10);
  return rows.map(({ mapping, jiraField }) => {
    const meta = editmeta[jiraField];
    const type = customFieldType(jiraField, meta);
    const fresh = classifyFreshField(String(mapping.freshField || ''));
    const entry = { jiraField, freshField: mapping.freshField, ...(type ? { type, check: `fresh_custom_${type}_to_jira` } : {}) };
    if (!meta) return { ...entry, reason: 'Jira field is not on the edit screen of the test issue' };
    if (mapping.condition?.freshFilters?.length && rows.filter(row => row.jiraField === jiraField).length === 1) {
      return { ...entry, reason: `The row has a condition and is left to the ${conditionCheck} check` };
    }
    if (!type) return { ...entry, reason: `Jira field type ${meta.schema?.type || 'unknown'} is not covered` };
    if (rows.filter(row => row.jiraField === jiraField).length > 1) return { ...entry, reason: 'More than one mapping writes this Jira field' };
    if (mapping.valueMapping?.length || (mapping.emptyFallback ?? '') !== '') return { ...entry, reason: 'Value mappings and empty fallbacks are not covered' };
    if (fresh.kind === 'standard' && !((type === 'labels' || type === 'multiselect') && fresh.key === 'tags')) return { ...entry, reason: `Freshworks standard field ${fresh.key} is not covered` };
    if (jiraFiltered.includes(jiraField.toLowerCase()) || freshFiltered.includes(fresh.key.toLowerCase())) {
      return { ...entry, reason: 'A trigger filter for synced items names this field' };
    }
    let values;
    // Labels the run did not write (such as the rule's new-item label, which the tags -> labels merge keeps, JFSHD-110) are not compared.
    let ownLabel = () => true;
    if (type === 'option' || type === 'multiselect') {
      const options = (meta.allowedValues || []).filter(option => option?.value != null && option.disabled !== true).slice(0, 2);
      // A Freshworks multi select (or tags) holds a list.
      values = options.map(option => type === 'option' ? [option.value, option.value] : [[option.value], sortedList([option.value])]);
    } else if (type === 'textarea') {
      values = ['first', 'second'].map(word => `${prefix} ${word}\nSecond line`).map(text => [text, lines(text)]);
    } else if (type === 'number') {
      values = [[17, 17], [42, 42]];
    } else if (type === 'date') {
      values = [day(0), day(1)].map(date => [date, date]);
    } else if (type === 'datetime') {
      values = [day(0), day(1)].map(date => [date, `${date}T00:00:00.000Z`]);
    } else if (type === 'user') {
      const users = [];
      for (const row of rule.userSync?.userMappings || []) {
        if (Number.isSafeInteger(Number(row.freshUserId)) && Number(row.freshUserId) > 0 && row.jiraAccountId
          && !users.some(([id, account]) => id === Number(row.freshUserId) || account === row.jiraAccountId)) users.push([Number(row.freshUserId), row.jiraAccountId]);
      }
      // With one mapped user the field is cleared in between, so the user is always a change.
      values = users.length === 1 ? [...users, [null, '']] : users.slice(0, 2);
    } else {
      // Freshdesk tags are at most 32 characters: the run's random suffix identifies them.
      const shortTag = `lt-${tag.slice(-8)}`;
      const marker = fresh.key === 'tags' ? shortTag : tag;
      ownLabel = label => String(label).toLowerCase().startsWith(`${marker}-`);
      const labels = fresh.key === 'tags' ? [[`${shortTag}-a`, `${shortTag}-b`], [`${shortTag}-c`]] : [`${tag}-a`, `${tag}-b`];
      values = labels.map(value => [value, sortedList(value)]);
    }
    if (!values.length) return { ...entry, reason: type === 'user' ? 'No user mapping with a Freshworks agent ID and a Jira account ID' : 'The Jira field lists no allowed option' };
    const { fresh: normalizeFresh, jira: normalizeJira } = normalizers[type];
    const read = ticket => fresh.kind === 'standard' ? ticket?.[fresh.key] : ticket?.custom_fields?.[fresh.key];
    return { ...entry,
      mappings: values.map(([source, target]) => ({ source, target })),
      freshUpdate: value => fresh.kind === 'standard' ? { [fresh.key]: value } : { customFields: { [fresh.key]: value } },
      readFresh: ticket => normalizeFresh(read(ticket)),
      readJira: fields => normalizeJira(type === 'labels' ? (fields?.[jiraField] || []).filter(ownLabel) : fields?.[jiraField]),
      // Freshworks -> Jira runs list Jira field ids; Jira -> Freshworks runs list standard fields or `customFields` as a whole.
      echoFields: { jira: [jiraField], fresh: mapping.direction === 'FRESH_TO_JIRA' || rule.direction === 'FRESH_TO_JIRA' ? [] : [fresh.kind === 'standard' ? fresh.key : 'customFields'] } };
  });
}

/**
 * The condition switch scenario (JFSHD-95): the first runnable Freshworks -> Jira row with a condition on the ticket.
 * The condition reads a custom field, `urgency` or `impact`; the row copies a custom field or `resolution_notes`.
 * It has the condition values that meet and do not meet it (`values`), two source texts (`sources`), the Freshworks
 * write `freshUpdate({ condition, source })`, the reads `readCondition(ticket)`, `readFresh(ticket)` and
 * `readJira(fields)`, and the `echoFields` of the typed scenarios. Without such a row it is `{ check, reason }`.
 */
export function conditionScenario(rule, editmeta, { prefix = 'live-test', classifyFreshField }) {
  const refuse = reason => ({ check: conditionCheck, reason });
  if (rule.direction === 'JIRA_TO_FRESH' || rule.conflictResolution === 'JIRA_WINS') return refuse('Rule direction or conflict authority prevents Freshworks -> Jira updates');
  if (!editmeta || !Object.keys(editmeta).length) return refuse('Jira edit screen metadata of the test issue could not be read');
  const rows = (rule.fieldMappings || []).map(mapping => ({ mapping, jiraField: String(mapping.jiraField || '').replace(/^fields\./, '') }))
    .filter(({ mapping }) => mapping.direction !== 'JIRA_TO_FRESH');
  const jiraFiltered = filteredFields(rule.triggerFilters?.jiraFilters);
  const freshFiltered = filteredFields(rule.triggerFilters?.freshFilters);
  // A custom field or one of the `standard` fields. The classifier calls the subject and the description custom too.
  const freshKey = (name, standard) => {
    const { kind, key } = classifyFreshField(String(name || ''));
    const usable = kind === 'standard' ? standard.includes(key) : !['', 'subject', 'title', 'description'].includes(key.toLowerCase());
    return usable ? { kind, key } : undefined;
  };
  const read = (ticket, { kind, key }) => kind === 'standard' ? ticket?.[key] : ticket?.custom_fields?.[key];
  const scenario = ({ mapping, jiraField }) => {
    const nodes = mapping.condition.freshFilters;
    const [node] = nodes;
    const operator = String(node.operator || 'CONTAINS').toUpperCase();
    const value = String(node.value ?? '').trim();
    if (mapping.syncOnUpdate === false) return refuse('The row does not sync on update');
    if (nodes.length !== 1 || node.conditions || !['EQUALS', 'NOT_EQUALS'].includes(operator) || !value) return refuse('The condition is not a single EQUALS or NOT_EQUALS with a value');
    const source = freshKey(mapping.freshField, ['resolution_notes']);
    const condition = freshKey(node.field, ['urgency', 'impact']);
    if (!source) return refuse('The Freshworks source is not a custom field or resolution_notes');
    if (!condition || condition.key.toLowerCase() === source.key.toLowerCase()) return refuse('The condition does not read another custom field, urgency or impact');
    const numeric = condition.kind === 'standard';
    if (numeric && !['1', '2', '3'].includes(value)) return refuse('The urgency or impact value is not 1, 2 or 3');
    const { type, custom = '' } = editmeta[jiraField]?.schema || {};
    if (!/^customfield_\d+$/.test(jiraField) || jiraField === rule.jiraCustomFieldForTicketId || type !== 'string' || !/:text(field|area)$/.test(custom)) {
      return refuse('The Jira field is not a text custom field on the edit screen of the test issue');
    }
    if (mapping.valueMapping?.length || (mapping.emptyFallback ?? '') !== '') return refuse('Value mappings and empty fallbacks are not covered');
    if (rows.some(row => row.mapping !== mapping && row.jiraField === jiraField && row.mapping.syncOnUpdate !== false)) return refuse('More than one mapping writes this Jira field');
    if (jiraFiltered.includes(jiraField.toLowerCase()) || [source, condition].some(({ key }) => freshFiltered.includes(key.toLowerCase()))) {
      return refuse('A trigger filter for synced items names a field of the row');
    }
    const matching = numeric ? Number(value) : value;
    const other = numeric ? (matching === 1 ? 2 : 1) : `${prefix}-other`;
    return { check: conditionCheck, jiraField, freshField: mapping.freshField, conditionField: node.field,
      values: operator === 'EQUALS' ? { met: matching, unmet: other } : { met: other, unmet: matching },
      sources: ['first', 'second'].map(word => `${prefix} condition ${word}`),
      freshUpdate: changes => {
        const top = {}, customFields = {};
        for (const [field, change] of [[condition, changes.condition], [source, changes.source]]) {
          if (change !== undefined) (field.kind === 'standard' ? top : customFields)[field.key] = change;
        }
        return Object.keys(customFields).length ? { ...top, customFields } : top;
      },
      readCondition: ticket => String(read(ticket, condition) ?? ''),
      readFresh: ticket => (source.kind === 'standard' ? htmlLines : lines)(read(ticket, source)),
      // The textarea normalizer also reads a plain string.
      readJira: fields => normalizers.textarea.jira(fields?.[jiraField]),
      echoFields: { jira: [jiraField], fresh: mapping.direction === 'FRESH_TO_JIRA' || rule.direction === 'FRESH_TO_JIRA' ? []
        : [source.kind === 'standard' ? source.key : 'customFields'] } };
  };
  let refusal;
  for (const row of rows.filter(({ mapping }) => mapping.condition?.freshFilters?.length)) {
    const result = scenario(row);
    if (!result.reason) return result;
    refusal ??= `${row.jiraField}: ${result.reason}`;
  }
  return refuse(refusal || 'No Freshworks -> Jira mapping row with a condition');
}

/**
 * The four steps of a condition switch: the value waits while the condition is not met, is sent once it is (although the
 * source did not change), and stays in Jira when the condition ends. Each step needs the one before, so the first
 * failure ends the run. Returns the failed steps.
 */
export async function runConditionScenario({ scenario, readCondition, readSource, readTarget, write, sync, waitSource, waitMapped, record, checkAbort = () => {} }) {
  const { values: { met, unmet }, sources: [first, second] } = scenario;
  const plan = [
    { phase: 'unmet', changes: { condition: unmet, source: first } },
    { phase: 'switch_on', changes: { condition: met }, sent: first },
    { phase: 'unmet_again', changes: { condition: unmet, source: second }, kept: first },
    { phase: 'switch_on_again', changes: { condition: met }, sent: second }
  ];
  for (const { phase, changes, sent, kept } of plan) {
    checkAbort();
    const step = { phase, ...changes, status: 'running' };
    record(step);
    try {
      const before = await readTarget();
      checkAbort();
      await write(changes);
      await waitSource(changes.condition, readCondition);
      if (changes.source !== undefined) await waitSource(changes.source, readSource);
      await sync();
      if (sent !== undefined) await waitMapped(sent, sent, readSource, readTarget);
      else if (!equal(await readTarget(), kept ?? before)) throw Object.assign(new Error('Jira field changed'), { code: 'JIRA_CHANGED_WHILE_UNMET' });
      step.status = 'passed';
    } catch (error) {
      step.status = error instanceof UnsupportedFieldCheck ? 'unsupported' : 'failed';
      step.reason = error instanceof UnsupportedFieldCheck ? error.message : (error.code || 'Provider or verification error');
      record(step);
      checkAbort();
      return [step];
    }
    record(step);
  }
  return [];
}

/**
 * Milliseconds of a Hub API timestamp. Queue `updatedAt` is SQLite CURRENT_TIMESTAMP text (`YYYY-MM-DD HH:MM:SS`),
 * UTC without a zone, which `Date.parse` alone reads as local time.
 */
const apiTimeMs = value => {
  const raw = String(value ?? '');
  return Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(raw) ? `${raw.replace(' ', 'T')}Z` : raw);
};

/** True once each polled direction of the rule completed a polling cycle that started at or after `since`. */
export function pollCycleSince(states, integrationId, directions, since) {
  return directions.every(direction => states.some(state => state.integrationId === integrationId && state.direction === direction
    && Date.parse(state.cursor) >= since && Date.parse(state.lastCompletedAt) >= since));
}

/**
 * The no-echo step of a field check. Waits for two polling cycles of the rule that start after `settledAt` (the end
 * of the last manual sync) and for the pair to have no waiting or running job, then reads the log run of every job
 * of the pair that finished since `since` (the first write of the check), other than the `exclude` ids. `echoes` are
 * the Jira -> Freshworks runs that list one of `echoFields.fresh` (nothing but the Hub changed Jira meanwhile) and the
 * runs finished after `settledAt` that list any echo field. A Freshworks -> Jira run before `settledAt` can be a poll
 * that saw the test write before its manual sync did, so it does not count.
 */
export async function customFieldQuiet({ api, integrationId, pair, directions, since, settledAt, exclude, echoFields, pause, checkAbort, pairJobs }) {
  const waitFor = async read => {
    for (;;) {
      checkAbort();
      if (await read()) return;
      await pause();
    }
  };
  const cycle = from => waitFor(async () => pollCycleSince((await api('GET', '/polling/status')).states || [], integrationId, directions, from));
  await cycle(settledAt);
  await cycle(Date.now());
  // Waiting and running jobs are read in full; finished ones down to a job updated before `newerThan` (newest first).
  const listJobs = async (status, newerThan) => {
    const jobs = [];
    for (let page = 0; page < 20; page++) {
      const { jobs: rows = [], total = 0 } = await api('GET', `/queue?status=${status}&limit=200&offset=${page * 200}`);
      jobs.push(...rows);
      if (!rows.length || jobs.length >= total || (newerThan !== undefined && apiTimeMs(rows.at(-1).updatedAt) < newerThan)) break;
    }
    return jobs;
  };
  await waitFor(async () => !pairJobs([...await listJobs('PENDING'), ...await listJobs('PROCESSING')], pair).length);
  // The queue keeps whole seconds.
  const from = since - since % 1000;
  const finished = async status => pairJobs(await listJobs(status, from), pair)
    .filter(job => apiTimeMs(job.updatedAt) >= from && !exclude.has(job.id));
  const failed = await finished('FAILED');
  const runs = [];
  for (const job of [...await finished('COMPLETED'), ...failed]) {
    const [run] = (await api('GET', `/logs/runs?runId=${encodeURIComponent(job.id)}`)).runs || [];
    runs.push({ jobId: job.id, type: job.type, direction: run?.direction ?? null, finishedAt: job.updatedAt,
      updatedFields: (run?.entries || []).flatMap(row => row.payload?.updatedFields || []) });
  }
  const settled = settledAt - settledAt % 1000;
  const lists = (run, fields) => run.updatedFields.some(field => fields.includes(field));
  const echoes = runs.filter(run => (run.direction === 'JIRA_TO_FRESH' && lists(run, echoFields.fresh))
    || (apiTimeMs(run.finishedAt) >= settled && lists(run, [...echoFields.jira, ...echoFields.fresh])));
  return { runs, failedJobs: failed.map(job => job.id), echoes: echoes.map(run => run.jobId) };
}
