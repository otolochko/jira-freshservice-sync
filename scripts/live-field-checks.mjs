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
    : String(m.jiraField).replace(/^fields\./, '').toLowerCase() === field)) {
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
