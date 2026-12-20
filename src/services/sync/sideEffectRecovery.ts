import crypto from 'node:crypto';
import { AppDatabase } from '../../db/database.js';
import { classifySyncError } from '../queue/errorClassifier.js';
import { currentTrace } from '../trace/traceContext.js';

export interface SideEffectIdentity {
  kind: string;
  integrationId: string;
  linkId: string;
  sourceId: string;
  marker: string;
  sourceSnapshot?: unknown;
}

/** Stable local reservation key shared by delivery and ledger completion. */
export function sideEffectKey(identity: Pick<SideEffectIdentity, 'kind' | 'integrationId' | 'linkId' | 'sourceId'>): string {
  return JSON.stringify([identity.kind, identity.integrationId, identity.linkId, identity.sourceId]);
}

/** Deterministic suffix lets a Jira attachment be located after an ambiguous upload. */
export function recoveryAttachmentFilename(filename: string, identity: Omit<SideEffectIdentity, 'marker'>): string {
  const hash = crypto.createHash('sha256').update(JSON.stringify([identity.kind, identity.integrationId, identity.linkId, identity.sourceId])).digest('hex').slice(0, 24);
  const dot = filename.lastIndexOf('.');
  const extension = dot > 0 ? filename.slice(dot) : '';
  const stem = dot > 0 ? filename.slice(0, dot) : filename;
  return `${stem.slice(0, 160)}.sync-${hash}${extension.slice(0, 20)}`;
}

/** The id and key of a provider result: what is stored in the intent, and all a debug trace names of it. */
export function compactResult(result: any): any {
  if (!result || typeof result !== 'object') return null;
  return { ...(result.id == null ? {} : { id: result.id }), ...(result.key == null ? {} : { key: result.key }) };
}

/** Persist before POST; a missing lookup result never authorizes repeating an uncertain write. */
export async function deliverSideEffect<T>(options: {
  db: AppDatabase;
  identity: SideEffectIdentity;
  find: () => Promise<T[]>;
  create: () => Promise<T>;
  prepare?: () => Promise<void>;
  valid?: (result: T) => boolean;
}): Promise<T> {
  const { db, identity } = options;
  if (!identity.sourceId || identity.sourceId === 'undefined' || identity.sourceId === 'null') throw new Error('Side-effect source ID is required');
  const trace = currentTrace();
  const where = () => ({ kind: identity.kind, sourceId: identity.sourceId, marker: identity.marker });
  const refOf = (value: unknown): string => { const ref = compactResult(value); return String(ref?.key ?? ref?.id ?? 'unknown'); };
  const key = sideEffectKey(identity);
  const intent = db.getSideEffectIntent(key);
  if (intent?.remoteResult) {
    if (options.valid && !options.valid(intent.remoteResult.result)) throw new Error(`Invalid stored recovery result for ${identity.marker}`);
    trace?.info(`Side-effect ${identity.kind} ${identity.sourceId}: stored result ${refOf(intent.remoteResult.result)} reused`, { ...where(), result: compactResult(intent.remoteResult.result) });
    return intent.remoteResult.result as T;
  }
  // Read failures propagate with their provider status, including rate-limit headers.
  const matches = await options.find();
  if (!Array.isArray(matches)) throw new Error(`Invalid recovery listing for ${identity.marker}`);
  if (matches.length > 1) {
    trace?.info(`Side-effect ${identity.kind} ${identity.sourceId}: the marker search found ${matches.length} remote items [${matches.map(refOf).join(', ')}], operator reconciliation required`,
      { ...where(), matches: matches.map(refOf) });
    throw new Error(`Multiple remote items match ${identity.marker}; operator reconciliation required`);
  }
  if (matches.length === 1) {
    if (options.valid && !options.valid(matches[0])) throw new Error(`Invalid remote recovery match for ${identity.marker}`);
    if (!intent) db.beginSideEffectIntent(key, identity);
    db.setSideEffectIntentResult(key, { result: compactResult(matches[0]) });
    trace?.info(`Side-effect ${identity.kind} ${identity.sourceId}: the marker search found ${refOf(matches[0])}, recovered and intent recorded`, { ...where(), result: compactResult(matches[0]) });
    return matches[0];
  }
  trace?.info(`Side-effect ${identity.kind} ${identity.sourceId}: the marker search found 0 remote items`, { ...where(), reservation: intent ? 'held' : 'none' });
  if (intent) {
    trace?.info(`Side-effect ${identity.kind} ${identity.sourceId}: outcome unknown, a reservation from an earlier attempt is held`, { ...where(), reservedAt: intent.createdAt });
  }
  if (intent) throw new Error(`Side-effect outcome unknown for ${identity.kind} ${identity.sourceId}; inspect provider for ${identity.marker} and reconcile side_effect_intents before retrying. Provider visibility may be delayed.`);
  // Local downloads/validation cannot make the remote outcome uncertain.
  await options.prepare?.();
  // Another caller may have reserved the same item during the preflight read.
  if (!db.beginSideEffectIntent(key, identity)) {
    trace?.info(`Side-effect ${identity.kind} ${identity.sourceId}: reservation conflict, another caller reserved ${identity.marker}`, where());
    throw new Error(`Side-effect already reserved for ${identity.marker}; retry recovery before posting`);
  }
  trace?.info(`Side-effect ${identity.kind} ${identity.sourceId}: reservation taken, creating`, where());
  let result: T;
  try { result = await options.create(); }
  catch (error: any) {
    const status = error?.response?.status ?? error?.status;
    if ([400, 401, 403, 404, 405, 413, 422, 429].includes(status)) {
      db.deleteUnacceptedSideEffectIntent(key);
      trace?.info(`Side-effect ${identity.kind} ${identity.sourceId}: create rejected with HTTP ${status}, reservation deleted`, { ...where(), status });
    } else {
      trace?.info(`Side-effect ${identity.kind} ${identity.sourceId}: create failed without a definite answer (${status ?? error?.code ?? error?.name ?? 'error'}), reservation kept`,
        { ...where(), status, code: error?.code, error: error?.message });
    }
    throw error;
  }
  if (options.valid && !options.valid(result)) {
    trace?.info(`Side-effect ${identity.kind} ${identity.sourceId}: invalid remote response (${refOf(result)}), the reservation stays so the accepted item can be recovered`, { ...where(), result: compactResult(result) });
    throw new Error(`Invalid remote response for ${identity.marker}; recover the accepted item before retrying`);
  }
  // The envelope records acceptance even when the provider omits its response ID.
  db.setSideEffectIntentResult(key, { result: compactResult(result) });
  trace?.debug(`Side-effect ${identity.kind} ${identity.sourceId}: created ${refOf(result)}`, { ...where(), result: compactResult(result) });
  return result;
}

/** Continue independent items, retaining the most actionable provider classification. */
export function throwSideEffectFailures(errors: unknown[]): void {
  if (!errors.length) return;
  const trace = currentTrace();
  if (trace) {
    errors.forEach((error, index) => {
      try {
        const classified = classifySyncError(error);
        trace.warn(`Side-effect delivery failed (${index + 1} of ${errors.length}): ${classified.category}: ${classified.sanitizedMessage}`, { category: classified.category, statusCode: classified.statusCode });
      } catch { /* a failure that cannot be classified is still thrown below */ }
    });
  }
  if (errors.length === 1) throw errors[0];
  const ranked = errors.map(error => ({ error: error as any, classified: classifySyncError(error) }));
  const rank = (category: string) => category === 'RATE_LIMIT' ? 5 : category === 'AUTH' ? 4
    : ['NETWORK_ERROR', 'UPSTREAM_OUTAGE', 'CONFLICT'].includes(category) ? 3 : category === 'UNKNOWN' ? 2 : 1;
  ranked.sort((a, b) => rank(b.classified.category) - rank(a.classified.category)
    || (b.classified.retryDelaySec || 0) - (a.classified.retryDelaySec || 0));
  const primary = ranked[0].error;
  const aggregate = new AggregateError(errors, `${errors.length} side-effect deliveries failed; retry or reconcile failed items`, { cause: primary });
  Object.assign(aggregate, { response: primary?.response, status: primary?.status, code: primary?.code, connectionId: primary?.connectionId });
  throw aggregate;
}

/** Resource groups continue after a failed group so attachments cannot starve task delivery. */
export async function runSideEffects(operations: Array<() => Promise<void>>): Promise<void> {
  const failures: unknown[] = [];
  for (const operation of operations) {
    try { await operation(); } catch (error) { failures.push(error); }
  }
  throwSideEffectFailures(failures);
}
