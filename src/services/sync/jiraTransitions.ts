import crypto from 'node:crypto';
import type { AppDatabase } from '../../db/database.js';
import type { JiraClient } from '../jira/jiraClient.js';
import { textToAdf } from '../jira/adfHelper.js';
import { renderTemplate } from './textTemplate.js';
import { currentTrace } from '../trace/traceContext.js';
import { traceValue } from '../trace/traceValues.js';
import type { FreshSyncEvent, IntegrationRule, JiraTransitionField, JiraTransitionPath } from '../../types/index.js';

/** Jira workflow transitions with a deterministic "no such transition" failure. */

/** Deterministic "workflow has no such transition" failure; retrying cannot fix it. */
export class JiraTransitionUnavailableError extends Error {
  /**
   * @param currentStatus The status the issue is in: the one it started in, or the one the last transition reached.
   * @param jiraTransitionHops Destination statuses of the transitions already made, when a configured path stopped part way.
   */
  constructor(message: string, readonly currentStatus?: string, readonly jiraTransitionHops?: string[]) {
    super(message);
    this.name = 'JiraTransitionUnavailableError';
  }
}

/** The rule settings a transition into a mapped status uses (Freshworks -> Jira updates and creations). */
export interface JiraTransitionOptions {
  fields?: JiraTransitionField[];
  paths?: JiraTransitionPath[];
  /** Replaces `{{freshId}}` in field values. */
  freshId?: number | string;
}

/** Outcome of a transition: whether the issue moved, and configured fields that were not sent. */
export interface JiraTransitionResult {
  moved: boolean;
  /** Configured fields that are not on the screen of the transition used. */
  skippedFields: string[];
  /** Configured fields whose value matches none of the values the screen allows. */
  unmatchedFields: string[];
}

/** Transition options of a rule for one Freshworks ticket. */
export function jiraTransitionOptions(integration: IntegrationRule, freshId: number | string): JiraTransitionOptions {
  return { fields: integration.jiraTransitionFields, paths: integration.jiraTransitionPaths, freshId };
}

/**
 * Destination statuses of the transitions made before an error, when a configured path stopped part way. Set on the
 * original error object (never a wrapper, so a 429 keeps its response and connection tag: Project Pitfalls §20).
 */
export function jiraTransitionHops(error: unknown): string[] | undefined {
  const hops = (error as { jiraTransitionHops?: unknown } | null | undefined)?.jiraTransitionHops;
  return Array.isArray(hops) && hops.length ? hops as string[] : undefined;
}

const sameName = (name: unknown, wanted: string): boolean => typeof name === 'string' && name.toLowerCase() === wanted.toLowerCase();
const isEmptyValue = (value: unknown): boolean => value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
/** A transition screen field Jira requires and gives no default: the transition fails unless the field is sent or filled. */
const isRequiredWithoutDefault = (field: any): boolean => Boolean(field?.required && !field.hasDefaultValue);

/** Schema types whose `allowedValues` are references sent as `{ id }`. */
const REFERENCE_TYPES = new Set(['resolution', 'priority', 'securitylevel', 'option', 'option-with-child', 'component', 'version']);

/** One configured value shaped by its transition screen field; undefined when the screen allows no matching value. */
function shapeTransitionValue(screen: any, text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { return JSON.parse(trimmed); } catch { /* not JSON: shaped as text below */ }
  }
  const schema = screen?.schema ?? {};
  const type = schema.type;
  const itemType = type === 'array' ? schema.items : type;
  const allowed: any[] | undefined = Array.isArray(screen?.allowedValues) && screen.allowedValues.length ? screen.allowedValues : undefined;
  if (allowed && REFERENCE_TYPES.has(itemType)) {
    // Never send a value the screen certainly rejects.
    const match = allowed.find(option => ['name', 'value', 'id'].some(key => option?.[key] != null && sameName(String(option[key]), trimmed)));
    if (!match) return undefined;
    const reference = match.id != null ? { id: String(match.id) } : match.value != null ? { value: match.value } : { name: match.name };
    return type === 'array' ? [reference] : reference;
  }
  if (type === 'resolution' || type === 'priority' || type === 'securitylevel') return { name: trimmed };
  if (type === 'option' || type === 'option-with-child') return { value: trimmed };
  if (type === 'array') {
    if (itemType === 'option') return [{ value: trimmed }];
    if (itemType === 'string') return [trimmed];
    if (itemType === 'component' || itemType === 'version') return [{ name: trimmed }];
    return text;
  }
  if (type === 'user') return { accountId: trimmed };
  if (type === 'number') return trimmed !== '' && Number.isFinite(Number(trimmed)) ? Number(trimmed) : text;
  if (type === 'string' && (String(schema.custom ?? '').endsWith(':textarea') || schema.system === 'environment')) return textToAdf(text);
  return text;
}

/**
 * The fields sent with one transition: each configured row for its destination that is on the transition screen
 * and still empty on the issue (a value is never overwritten), shaped by the screen schema. A value that parses as
 * a JSON object or array is sent as is; `{{freshId}}` is replaced by the ticket id. Rows not on the screen are
 * reported in `skippedFields`, values the screen does not allow in `unmatchedFields`.
 */
export function shapeTransitionFields(transition: any, rows: JiraTransitionField[], issueFields: Record<string, any> | undefined, freshId?: number | string): {
  fields: Record<string, unknown>; skippedFields: string[]; unmatchedFields: string[];
} {
  const fields: Record<string, unknown> = {};
  const skippedFields: string[] = [];
  const unmatchedFields: string[] = [];
  for (const row of rows) {
    const screen = transition?.fields?.[row.field];
    if (!screen) { skippedFields.push(row.field); continue; }
    if (!isEmptyValue(issueFields?.[row.field])) continue;
    const text = renderTemplate(row.value, { freshId });
    const value = shapeTransitionValue(screen, text);
    if (value === undefined) unmatchedFields.push(row.field);
    else fields[row.field] = value;
  }
  return { fields, skippedFields, unmatchedFields };
}

/**
 * Picks one of several transitions into the same status. Transitions with a required screen field that is empty
 * on the issue and would not be sent are dropped (unless that drops them all); then the one with the most
 * configured fields on its screen wins; a tie keeps Jira's order.
 */
function selectTransition(candidates: any[], rows: JiraTransitionField[], issueFields: Record<string, any>, freshId?: number | string) {
  const shaped = candidates.map(transition => ({ transition, ...shapeTransitionFields(transition, rows, issueFields, freshId) }));
  /** The required screen fields that would stay empty: set by neither the rule nor the issue. */
  const blockingFields = (option: typeof shaped[number]): string[] => Object.entries(option.transition?.fields ?? {}).filter(([id, field]: [string, any]) =>
    isRequiredWithoutDefault(field) && !Object.hasOwn(option.fields, id) && isEmptyValue(issueFields[id])).map(([id]) => id);
  const blockedBy = shaped.map(blockingFields);
  const pool = shaped.filter((_, index) => !blockedBy[index].length);
  const onScreen = (option: typeof shaped[number]) => rows.filter(row => option.transition?.fields?.[row.field]).length;
  const chosen = (pool.length ? pool : shaped).reduce((best, option) => onScreen(option) > onScreen(best) ? option : best);
  const trace = currentTrace();
  if (trace) {
    const blocked = shaped.flatMap((option, index) => blockedBy[index].length ? [{ id: option.transition?.id, name: option.transition?.name, fields: blockedBy[index] }] : []);
    if (blocked.length) {
      trace.info(`Transitions blocked by required fields: ${blocked.map(entry => `#${entry.id} needs ${entry.fields.join(', ')}`).join('; ')}` +
        (pool.length ? '' : ' (that would drop all candidates, so all were kept)'), blocked);
    }
    trace.info(`Chose transition #${chosen.transition?.id} "${chosen.transition?.name}" → "${chosen.transition?.to?.name}" (${onScreen(chosen)} configured fields on its screen)`);
  }
  return chosen;
}

/**
 * The configured path and transition fields of a destination status. `configured` false: the move is one transition list
 * and one transition, without an issue read first (also what the bulk preview's request estimate asks, JFSHD-157).
 */
export function transitionSetup(status: string, options?: JiraTransitionOptions) {
  const path = options?.paths?.find(entry => sameName(entry.jiraStatus, status));
  const via = path?.via ?? [];
  const rows = (options?.fields ?? []).filter(row => sameName(row.jiraStatus, status) || via.some(name => sameName(row.jiraStatus, name)));
  return { path, via, rows, configured: Boolean(path) || rows.length > 0 };
}

/**
 * Moves the issue into `status`. Without configured transition fields or a path for the status, this is the
 * original behaviour: the first transition whose destination (else whose name) matches. With them, the screen
 * fields of the rule are sent, and when no transition leads to the status directly, the rule's intermediate
 * statuses are walked in order (the furthest one reachable first; at most `via.length + 1` transitions).
 * An error after a transition was made carries `jiraTransitionHops` (see {@link jiraTransitionHops}).
 */
export async function transitionJiraIssue(client: JiraClient, issueKey: string, status: string, options?: JiraTransitionOptions): Promise<JiraTransitionResult> {
  const { via, rows, configured } = transitionSetup(status, options);
  const trace = currentTrace();
  if (!configured) {
    trace?.debug(`Transition of ${issueKey} to "${status}": no transition fields or path configured for it, the first transition leading there is used`);
    if (await client.transitionIssueToStatus(issueKey, status)) return { moved: true, skippedFields: [], unmatchedFields: [] };
    const issue = await client.getIssue(issueKey);
    if (issue.fields?.status?.name?.toLowerCase() === status.toLowerCase()) {
      trace?.info(`${issueKey} is already in "${status}": no transition`);
      return { moved: false, skippedFields: [], unmatchedFields: [] };
    }
    throw new JiraTransitionUnavailableError(`No Jira transition to status ${status} for ${issueKey}`, issue.fields?.status?.name);
  }

  const issue = await client.getIssue(issueKey);
  const startStatus: string | undefined = issue.fields?.status?.name;
  trace?.info(`Transition of ${issueKey} to "${status}" from "${startStatus}"`, { via, configuredFields: rows.map(row => `${row.field} (${row.jiraStatus})`) });
  if (sameName(startStatus, status)) {
    trace?.info(`${issueKey} is already in "${status}": no transition`);
    return { moved: false, skippedFields: [], unmatchedFields: [] };
  }
  let issueFields: Record<string, any> = issue.fields ?? {};
  let fieldsCurrent = true;
  let position = via.findIndex(name => sameName(startStatus, name));
  const hops: string[] = [];
  const skippedFields = new Set<string>();
  const unmatchedFields = new Set<string>();
  try {
    for (let step = 0; step <= via.length; step++) {
      const transitions = await client.getTransitions(issueKey, { expandFields: rows.length > 0 });
      trace?.debug(`Available transitions of ${issueKey} (step ${step + 1})`, transitions.map((t: any) => ({ id: t?.id, name: t?.name, to: t?.to?.name,
        ...(rows.length > 0 ? { required: Object.entries(t?.fields ?? {}).filter(([, field]) => isRequiredWithoutDefault(field)).map(([id]) => id) } : {}) })));
      let destination = status;
      let next = -1;
      let candidates = transitions.filter((t: any) => sameName(t?.to?.name, status));
      let candidateRule = 'by destination status';
      // The transition name counts only on the first lookup, as in the original behaviour; never for intermediate statuses.
      if (!candidates.length && !hops.length) {
        candidates = transitions.filter((t: any) => sameName(t?.name, status));
        candidateRule = 'by transition name';
      }
      for (let index = via.length - 1; !candidates.length && index > position; index--) {
        candidates = transitions.filter((t: any) => sameName(t?.to?.name, via[index]));
        if (candidates.length) { destination = via[index]; next = index; candidateRule = `via the intermediate status "${via[index]}"`; }
      }
      if (!candidates.length) break;
      trace?.info(`Transition candidates to "${status}" ${candidateRule}`, { ids: candidates.map((t: any) => t?.id) });
      const destinationRows = rows.filter(row => sameName(row.jiraStatus, destination));
      // The field values decide which configured fields are sent and, among several candidates, which ones a required
      // field would block; after a transition (whose fields or post-functions may have filled some) they are read again.
      const requiresField = (t: any) => Object.values(t?.fields ?? {}).some(isRequiredWithoutDefault);
      if (!fieldsCurrent && (destinationRows.some(row => candidates.some((t: any) => t?.fields?.[row.field])) ||
        (candidates.length > 1 && candidates.some(requiresField)))) {
        issueFields = (await client.getIssue(issueKey)).fields ?? {};
        trace?.debug(`Fields of ${issueKey} read again before choosing the transition (step ${step + 1}): the previous transition may have filled some`);
        fieldsCurrent = true;
      }
      const chosen = selectTransition(candidates, destinationRows, issueFields, options?.freshId);
      if (trace) {
        const id = chosen.transition?.id;
        if (chosen.skippedFields.length) trace.warn(`Transition fields not on the screen of transition #${id}: [${chosen.skippedFields.join(', ')}]`, { fields: chosen.skippedFields });
        if (chosen.unmatchedFields.length) trace.warn(`Transition field values the screen of transition #${id} does not allow: [${chosen.unmatchedFields.join(', ')}]`, { fields: chosen.unmatchedFields });
        if (Object.keys(chosen.fields).length) {
          trace.debug(`Fields sent with transition #${id}`, Object.fromEntries(Object.entries(chosen.fields).map(([field, value]) => [field, traceValue(value)])));
        }
      }
      await client.transitionIssue(issueKey, String(chosen.transition.id), chosen.fields);
      chosen.skippedFields.forEach(field => skippedFields.add(field));
      chosen.unmatchedFields.forEach(field => unmatchedFields.add(field));
      hops.push(typeof chosen.transition.to?.name === 'string' ? chosen.transition.to.name : destination);
      if (next < 0) return { moved: true, skippedFields: [...skippedFields], unmatchedFields: [...unmatchedFields] };
      position = next;
      fieldsCurrent = false;
    }
  } catch (error) {
    if (hops.length && error && typeof error === 'object') (error as { jiraTransitionHops?: string[] }).jiraTransitionHops = [...hops];
    throw error;
  }
  const reached = hops.length ? hops[hops.length - 1] : startStatus;
  trace?.info(`No transition leads from "${reached}" to "${status}" or an intermediate status`, { hops });
  throw new JiraTransitionUnavailableError(`No Jira transition to status ${status} for ${issueKey}` +
    (hops.length ? ` (stopped at "${reached}" after ${hops.length} transition${hops.length === 1 ? '' : 's'})` : ''),
  reached, hops.length ? hops : undefined);
}

/** Moves the issue into `status`; false when it already is there. See {@link transitionJiraIssue}. */
export async function ensureJiraStatus(client: JiraClient, issueKey: string, status: string, options?: JiraTransitionOptions): Promise<boolean> {
  return (await transitionJiraIssue(client, issueKey, status, options)).moved;
}

/**
 * Applies the initial status of a freshly created issue. An unavailable transition is logged as SKIPPED (the creation
 * succeeded and the issue keeps the status the workflow allows, JFSHD-214) and not retried; other errors propagate.
 * Returns the status the Jira snapshot may claim.
 * `onPartialChain` runs before any other error propagates after a configured path made a transition,
 * so the caller can record the status reached.
 */
export async function applyInitialJiraStatus(db: AppDatabase, client: JiraClient, integration: IntegrationRule, event: FreshSyncEvent, issueKey: string, ticketId: number, status: string,
  onPartialChain?: (hops: string[]) => Promise<void>): Promise<string | undefined> {
  try {
    await ensureJiraStatus(client, issueKey, status, jiraTransitionOptions(integration, ticketId));
    return status;
  } catch (err) {
    if (!(err instanceof JiraTransitionUnavailableError)) {
      const hops = jiraTransitionHops(err);
      if (hops && onPartialChain) await onPartialChain(hops);
      throw err;
    }
    currentTrace()?.info(`Initial status "${status}" could not be applied: ${err.message}; the issue keeps "${err.currentStatus}"`, { hops: err.jiraTransitionHops });
    db.addLog({ id: crypto.randomUUID(), integrationId: integration.id, jiraKey: issueKey, freshId: ticketId,
      triggerSource: event.triggerSource || 'POLLING', action: 'UPDATE_ISSUE', status: 'SKIPPED',
      message: `Initial status transition to "${status}" is not available in the Jira workflow for ${issueKey}; ` +
        (err.jiraTransitionHops?.length ? `status stopped at "${err.currentStatus}"` : 'status left unchanged') });
    return err.currentStatus;
  }
}
