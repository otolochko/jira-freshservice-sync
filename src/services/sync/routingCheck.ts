import { connectionSiteKey, ConnectionUnreadableError, type AppDatabase } from '../../db/database.js';
import { maintenanceState } from '../../db/maintenance.js';
import type { FreshTicket, IntegrationRule, JiraIssue, RoutingCheckResult, RoutingCheckRule, RoutingCheckStep, RoutingHolder, RoutingOutcome, SyncLink } from '../../types/index.js';
import type { FreshClient } from '../freshservice/freshClient.js';
import { adfToHtml } from '../jira/adfHelper.js';
import type { JiraClient } from '../jira/jiraClient.js';
import { classifySyncError } from '../queue/errorClassifier.js';
import { rateLimitedConnectionIds, ruleConnectionProblem } from '../queue/queueGates.js';
import type { RateLimitPause } from '../queue/rateLimitPause.js';
import { guardPendingCreationTarget } from './creationRecovery.js';
import { freshRoutingMismatch } from './freshRouting.js';
import { sameSiteSkipReason } from './handlerSteps.js';
import { jiraRoutingMismatch } from './jiraRouting.js';
import { findExistingLinkByJiraId } from './jiraToFresh.js';
import { isWithinSchedule } from './scheduleHelper.js';
import type { SyncEngine } from './syncEngine.js';
import { explainTriggerFilters, matchesTriggerFilters, resolveActiveTriggerFilters } from './triggerFilters.js';

/** A routing check that cannot start: the record or its connection cannot be used. */
export class RoutingCheckError extends Error {
  constructor(readonly statusCode: 400 | 404 | 409 | 500, message: string) {
    super(message);
    this.name = 'RoutingCheckError';
  }
}

export interface RoutingCheckDeps {
  db: AppDatabase;
  syncEngine: Pick<SyncEngine, 'jiraClientFor' | 'freshClientFor' | 'clientsForConnections'>;
  rateLimitPause?: RateLimitPause;
  now?: Date;
}

export interface RoutingCheckInput {
  connectionId: string;
  jiraKey?: string;
  freshTicketId?: number;
  /** The rule editor's rule, normalised as a save would; `saved` when a rule with its id exists. */
  draft?: { rule: IntegrationRule; saved: boolean };
}

/** The checked record as one connection returned it, and the client that read it. */
type Reading =
  | { provider: 'JIRA'; id: string; issueId?: string; title: string; data: JiraIssue & { fields: NonNullable<JiraIssue['fields']> }; client: JiraClient }
  | { provider: 'FRESH'; id: string; issueId?: undefined; title: string; data: FreshTicket; client: FreshClient };

const OUTCOME_ORDER: RoutingOutcome[] = ['LINKED', 'CREATING', 'MATCH', 'HELD', 'EXCLUDED', 'UNKNOWN', 'NO_MATCH'];

/** Reads the record through one connection; throws a RoutingCheckError with a sanitized text. */
async function readRecord({ db, syncEngine }: RoutingCheckDeps, connectionId: string, jiraKey: string | undefined, freshTicketId: number | undefined): Promise<Reading> {
  const notFound = jiraKey ? `Jira issue ${jiraKey} not found` : `Freshworks ticket ${freshTicketId} not found`;
  try {
    if (jiraKey) {
      const config = db.getJiraConnectionConfig(connectionId);
      if (!config) throw new RoutingCheckError(400, 'connectionId does not refer to a Jira connection');
      const client = syncEngine.jiraClientFor(connectionId, config);
      const issue = await client.getIssue(jiraKey);
      if (!issue?.fields) throw new RoutingCheckError(500, `Jira issue ${jiraKey} has no fields`);
      return { provider: 'JIRA', id: issue.key ?? jiraKey, issueId: issue.id ? String(issue.id) : undefined, title: issue.fields.summary || '', data: { ...issue, fields: issue.fields }, client };
    }
    const config = db.getFreshConnectionConfig(connectionId);
    if (!config) throw new RoutingCheckError(400, 'connectionId does not refer to a Freshworks connection');
    const client = syncEngine.freshClientFor(connectionId, config);
    const ticket = await client.getTicket(freshTicketId!);
    if (Number(ticket?.id) !== freshTicketId || ticket.deleted === true) throw new RoutingCheckError(404, notFound);
    return { provider: 'FRESH', id: String(ticket.id), title: ticket.subject || '', data: ticket, client };
  } catch (error: any) {
    if (error instanceof RoutingCheckError) throw error;
    if (error instanceof ConnectionUnreadableError) throw new RoutingCheckError(409, error.message);
    if (error?.response?.status === 404) throw new RoutingCheckError(404, notFound);
    throw new RoutingCheckError(500, classifySyncError(error).sanitizedMessage);
  }
}

/** The Freshworks values a rule names, for its scope (what a new ticket must have) or its target (what a create sets). */
function freshValues(rule: IntegrationRule, side: 'scope' | 'target'): string[] {
  return [
    rule.freshTicketType?.trim() && `type ${rule.freshTicketType.trim()}`,
    rule.freshDepartmentId && `department ${rule.freshDepartmentId}`,
    rule.freshGroupId && `group ${rule.freshGroupId}`,
    side === 'scope' && rule.freshCompanyId && `company ${rule.freshCompanyId}`,
    rule.freshProductId && `product ${rule.freshProductId}`,
    rule.freshWorkspaceId && `workspace ${rule.freshWorkspaceId}`
  ].filter((part): part is string => Boolean(part));
}

const jiraScope = (rule: IntegrationRule): string => `project ${rule.jiraProjectKey}${rule.jiraIssueType ? `, type ${rule.jiraIssueType}` : ''}`;

/**
 * Checks one record against every rule on its site, and optionally against an unsaved draft (JFSHD-168). Strictly
 * read-only: no database write, no lock, no job and no remote write (`jql/match` is a query). Each decision is the
 * handlers' own function (Project Pitfalls §10); a rule is checked with the record as its own connection returns it, so
 * an access problem of one connection leaves the other rules' results alone.
 */
export async function checkRouting(deps: RoutingCheckDeps, input: RoutingCheckInput): Promise<RoutingCheckResult> {
  const { db, syncEngine, rateLimitPause } = deps;
  const now = deps.now ?? new Date();
  const requestedId = input.jiraKey ?? String(input.freshTicketId);
  const own = await readRecord(deps, input.connectionId, input.jiraKey, input.freshTicketId);
  const { provider, issueId } = own;
  const isJira = provider === 'JIRA';

  const names = new Map(db.getConnectionSummaries().map(connection => [connection.id, connection.name]));
  const connectionRef = (id: string) => ({ id, name: names.get(id) ?? id });
  const siteIds = [input.connectionId, ...db.sameSiteConnectionIds(input.connectionId)];
  // sameSiteConnectionIds counts a connection whose site is unknown as the same one (Project Pitfalls §18).
  const unknownSites = new Set(siteIds.filter(id => {
    try {
      const connection = db.getConnection(id);
      return !connection || !connectionSiteKey(connection.type, connection.config).split('\n')[0];
    } catch { return true; }
  }));
  const sourceIdOf = (rule: IntegrationRule) => (isJira ? rule.jiraConnectionId : rule.freshConnectionId) ?? '';

  const { rules: saved, invalid } = db.listIntegrations();
  const draft = input.draft;
  const rules = draft ? [...saved.filter(rule => rule.id !== draft.rule.id), draft.rule] : saved;
  const relevant = rules.filter(rule => siteIds.includes(sourceIdOf(rule)));
  if (draft && !relevant.includes(draft.rule)) {
    throw new RoutingCheckError(400, `The draft does not use this ${isJira ? 'Jira' : 'Freshworks'} connection or another one to the same site`);
  }

  // The same record through each connection the rules use: another account may see other fields, or no record at all.
  const readings = new Map<string, Promise<Reading | RoutingCheckError>>([[input.connectionId, Promise.resolve(own)]]);
  const readingOf = (connectionId: string) => {
    let reading = readings.get(connectionId);
    if (!reading) {
      reading = readRecord(deps, connectionId, isJira ? own.id : undefined, isJira ? undefined : input.freshTicketId)
        .catch((error: RoutingCheckError) => error);
      readings.set(connectionId, reading);
    }
    return reading;
  };

  const linkOf = (connectionId: string, recordId = own.id): SyncLink | null => isJira
    ? db.getSyncLinkByJiraKey(connectionId, recordId) ?? (issueId ? findExistingLinkByJiraId(db, connectionId, issueId) : null)
    : db.getSyncLinkByFreshId(connectionId, Number(recordId));
  const intentDirection = isJira ? 'JIRA_TO_FRESH' : 'FRESH_TO_JIRA';
  const ruleNames = new Map([...saved, ...invalid].map(rule => [rule.id, rule.name]));
  const ruleName = (id: string) => ruleNames.get(id) ?? id;

  /** Why no (second) counterpart is created for the unlinked record under this rule, in the handler's order; null when one is. */
  const holdOf = (rule: IntegrationRule, connectionId: string, reading: Reading, link: SyncLink | null): Pick<RoutingCheckRule, 'hold'> & { outcome: RoutingOutcome } | null => {
    if (link) {
      return { outcome: 'HELD', hold: `Already linked to ${isJira ? `Freshworks ticket #${link.freshTicketId}` : `Jira issue ${link.jiraIssueKey}`} by rule '${ruleName(link.integrationId)}'` };
    }
    if (db.isRecordIgnored(rule.id, provider, reading.id, reading.issueId)) {
      return { outcome: 'EXCLUDED', hold: 'Unlinked with re-creation suppressed for this rule; Synced issues, Ignored records lifts it' };
    }
    const sameSite = sameSiteSkipReason(db, rule.id, provider, connectionId, reading.id, reading.issueId);
    if (sameSite) return { outcome: 'HELD', hold: sameSite };
    try {
      guardPendingCreationTarget(db, intentDirection, reading.provider === 'JIRA'
        ? adfToHtml(reading.data.fields.description) : String(reading.data.description ?? reading.data.description_text ?? ''));
    } catch (error) {
      return { outcome: 'HELD', hold: (error as Error).message };
    }
    const intent = db.getCreationIntent(intentDirection, reading.id, connectionId);
    // createWithRecovery refuses another rule's intent on the same connection, a rejected one too (Project Pitfalls §18).
    if (intent && intent.integrationId !== rule.id) {
      return { outcome: 'HELD', hold: `Rule '${ruleName(intent.integrationId)}' has reserved the creation of the counterpart (intent ${intent.marker}); resolve it there first` };
    }
    if (intent && !intent.rejected) {
      return { outcome: 'CREATING', hold: intent.remoteResult !== undefined
        ? `This rule already created the counterpart (intent ${intent.marker}); the next run whose checks pass links it and creates no second record`
        : `This rule started the creation and its outcome is unknown (intent ${intent.marker}); the next run whose checks pass searches for the created record, and if it finds none, the intent must be resolved or rejected` };
    }
    return null;
  };

  /** Freshservice only: polling of a rule without a workspace lists the primary one (Project Pitfalls §45). */
  const discoveryStep = async (rule: IntegrationRule, reading: Reading): Promise<RoutingCheckStep | null> => {
    if (reading.provider !== 'FRESH' || rule.freshWorkspaceId || !reading.data.workspace_id) return null;
    const workspaces = await reading.client.getWorkspaces().catch(() => null);
    const primary = workspaces?.items.find(workspace => workspace?.primary === true);
    // The conditions match all the same, so this open question does not hide an overlap (see the outcome).
    if (!primary) {
      return { check: 'DISCOVERY', result: 'UNKNOWN',
        text: `The rule names no workspace, so polling lists only the primary one; the workspaces could not be listed, so it is not known whether that is workspace ${reading.data.workspace_id} of this ticket` };
    }
    if (Number(primary.id) === Number(reading.data.workspace_id)) return null;
    return { check: 'DISCOVERY', result: 'FAILED',
      text: `The rule names no workspace, so polling lists only the primary one (${primary.name ?? primary.id}); this ticket is in workspace ${reading.data.workspace_id}. Only a manual sync would take it` };
  };

  const checkSteps = async (rule: IntegrationRule, reading: Reading, linked: boolean): Promise<RoutingCheckStep[]> => {
    const steps: RoutingCheckStep[] = [];
    const { data } = reading;
    if (reading.provider === 'JIRA' && reading.data.fields.issuetype?.subtask === true && reading.data.fields.parent?.key) {
      return [{ check: 'ROUTING', result: 'FAILED', text: `Sub-tasks follow the pair of their parent and are never routed on their own; check ${reading.data.fields.parent.key} instead` }];
    }
    if (linked) {
      const against = rule.direction === (isJira ? 'FRESH_TO_JIRA' : 'JIRA_TO_FRESH');
      steps.push({ check: 'ROUTING', result: against ? 'FAILED' : 'PASSED', text: against
        ? `Rule direction is one-way ${isJira ? 'Freshworks ⟶ Jira' : 'Jira ⟶ Freshworks'}: changes of this record are not sent`
        : 'A linked record stays with its rule whatever its project, type or group' });
    } else {
      const mismatch = reading.provider === 'JIRA' ? jiraRoutingMismatch(rule, reading.data) : freshRoutingMismatch(rule, reading.data);
      const scope = isJira ? jiraScope(rule) : freshValues(rule, 'scope').join(', ') || 'every new ticket';
      steps.push({ check: 'ROUTING', result: mismatch ? 'FAILED' : 'PASSED', text: mismatch ?? `Matches ${scope}` });
      const discovery = mismatch ? null : await discoveryStep(rule, reading);
      if (discovery) steps.push(discovery);
    }
    const active = resolveActiveTriggerFilters(rule.triggerFilters?.[isJira ? 'jiraFilters' : 'freshFilters'], linked);
    if (active.length > 0) {
      const matched = matchesTriggerFilters(data, active, rule, linked);
      steps.push({ check: 'FILTERS', result: matched ? 'PASSED' : 'FAILED',
        text: `${matched ? 'Matches' : 'Does not match'} the trigger filters for ${linked ? 'synced' : 'new'} records`,
        filters: explainTriggerFilters(data, active, rule, isJira ? 'jira' : 'fresh') });
    }
    if (reading.provider === 'JIRA' && rule.filterJiraJql) {
      const jql = rule.filterJiraJql;
      if (steps.some(step => step.result === 'FAILED')) {
        steps.push({ check: 'JQL', result: 'NOT_RUN', text: `Not checked, the record is already rejected: ${jql}` });
      } else {
        try {
          const matched = await reading.client.matchesIssueJql(reading.id, jql);
          steps.push({ check: 'JQL', result: matched ? 'PASSED' : 'FAILED', text: matched ? `Matches the JQL filter: ${jql}`
            // Seen live (2026-12-23): Jira Cloud answers jql/match for an unknown field or a syntax error with no match and no error.
            : `Does not match the JQL filter, or the JQL is not valid (Jira answers both alike; the rule editor's JQL test tells them apart): ${jql}` });
        } catch (error) {
          steps.push({ check: 'JQL', result: 'UNKNOWN', text: `The JQL filter could not be checked: ${classifySyncError(error).sanitizedMessage}` });
        }
      }
    }
    return steps;
  };

  const blockersOf = (rule: IntegrationRule): string[] => {
    const connectionProblem = ruleConnectionProblem({ getClients: () => rule.jiraConnectionId && rule.freshConnectionId
      ? syncEngine.clientsForConnections(rule.jiraConnectionId, rule.freshConnectionId) : null }, rule);
    const schedule = isWithinSchedule(rule, now);
    return [
      connectionProblem,
      schedule.allowed ? null : schedule.reason || 'Outside schedule',
      ...(rateLimitPause ? rateLimitedConnectionIds(rateLimitPause, rule).map(id => `The provider rate limit pauses connection '${connectionRef(id).name}'`) : [])
    ].filter((text): text is string => Boolean(text));
  };

  /** What is not settled about a rule's own pair; null when nothing is. */
  const pairNote = (connectionId: string, link: SyncLink): string | null => {
    if (unknownSites.has(connectionId)) return `Connection '${connectionRef(connectionId).name}' cannot be read, so it counts as the same site; the pair may belong to a record of another site`;
    if (link.metadata?.creationRecoveryNeedsReview) return 'The creation of this pair was recovered and waits for operator review; its fields sync only after a manual resume';
    return link.metadata?.pendingCreationRecovery ? 'The creation of this pair is not complete yet; the rule finishes it first' : null;
  };

  const checkRule = async (rule: IntegrationRule): Promise<RoutingCheckRule> => {
    const connectionId = sourceIdOf(rule);
    const reading = await readingOf(connectionId);
    const isDraft = rule === draft?.rule;
    const linked = linkOf(connectionId)?.integrationId === rule.id;
    const steps: RoutingCheckStep[] = reading instanceof RoutingCheckError
      ? [{ check: 'READ', result: 'UNKNOWN', text: `Connection '${connectionRef(connectionId).name}' cannot read this record: ${reading.message}` }]
      : await checkSteps(rule, reading, linked);
    // Read after the provider calls, so a pair linked meanwhile shows.
    const link = linkOf(connectionId);
    const hold = reading instanceof RoutingCheckError || link?.integrationId === rule.id ? null : holdOf(rule, connectionId, reading, link);
    const outcome: RoutingOutcome = link?.integrationId === rule.id ? 'LINKED'
      : steps.some(step => step.result === 'FAILED') ? 'NO_MATCH'
        : steps.some(step => step.result === 'UNKNOWN' && step.check !== 'DISCOVERY') ? 'UNKNOWN'
          : hold?.outcome ?? 'MATCH';
    const targetId = isJira ? rule.freshConnectionId : rule.jiraConnectionId;
    const target = isJira ? freshValues(rule, 'target').join(', ') : jiraScope(rule);
    return {
      integrationId: isDraft && !draft?.saved ? null : rule.id, name: rule.name, draft: isDraft, enabled: rule.enabled, direction: rule.direction,
      connection: connectionRef(connectionId), target: [targetId ? connectionRef(targetId).name : 'no connection', target].filter(Boolean).join(': '),
      outcome, steps, blockers: blockersOf(rule),
      hold: hold?.hold ?? (outcome === 'LINKED' ? pairNote(connectionId, link!) : null)
    };
  };

  /** The outcome and note of a rule that cannot be evaluated: it still owns the pair the database names. */
  const uncheckedOutcome = (connectionId: string, id: string): Pick<RoutingCheckRule, 'outcome' | 'hold'> => {
    const link = linkOf(connectionId);
    return link?.integrationId === id ? { outcome: 'LINKED', hold: pairNote(connectionId, link) } : { outcome: 'UNKNOWN', hold: null };
  };

  /** A rule that cannot be evaluated (for example filters stored in another shape) never hides the other rules (Project Pitfalls §25). */
  const uncheckedRule = (rule: IntegrationRule): RoutingCheckRule => ({
    integrationId: rule === draft?.rule && !draft.saved ? null : rule.id, name: rule.name, draft: rule === draft?.rule, enabled: rule.enabled,
    direction: rule.direction, connection: connectionRef(sourceIdOf(rule)), target: null,
    ...uncheckedOutcome(sourceIdOf(rule), rule.id),
    steps: [{ check: 'READ', result: 'UNKNOWN', text: 'This rule could not be checked; its stored configuration may be damaged' }], blockers: []
  });

  /** A rule whose stored configuration cannot be parsed: its connections are plain columns, so it is known to be on this site. */
  const invalidRows = siteIds.flatMap(connectionId => db.getIntegrationsUsingConnection(connectionId).flatMap(({ id }): RoutingCheckRule[] => {
    const row = invalid.find(rule => rule.id === id && rule.id !== draft?.rule.id);
    return row ? [{ integrationId: id, name: row.name, draft: false, enabled: row.enabled, direction: null, connection: connectionRef(connectionId), target: null,
      ...uncheckedOutcome(connectionId, id),
      steps: [{ check: 'READ', result: 'UNKNOWN', text: 'The stored configuration of this rule cannot be read' }], blockers: [] }] : [];
  }));

  const results = [...await Promise.all(relevant.map(rule => checkRule(rule).catch(() => uncheckedRule(rule)))), ...invalidRows].sort((a, b) =>
    OUTCOME_ORDER.indexOf(a.outcome) - OUTCOME_ORDER.indexOf(b.outcome) || Number(b.enabled) - Number(a.enabled) ||
    a.name.localeCompare(b.name) || String(a.integrationId).localeCompare(String(b.integrationId)));

  /** Every link and unfinished creation of the record on its site, whatever connection it went through. */
  const holders = siteIds.flatMap((connectionId): RoutingHolder[] => {
    const holder = (kind: RoutingHolder['kind'], integrationId: string, counterpart: string | null): RoutingHolder[] =>
      [{ kind, integrationId, integrationName: ruleName(integrationId), connection: connectionRef(connectionId), counterpart,
        ...(unknownSites.has(connectionId) && { siteUnknown: true as const }) }];
    const link = linkOf(connectionId);
    if (link) return holder('LINK', link.integrationId, isJira ? `#${link.freshTicketId}` : link.jiraIssueKey);
    const intent = db.getCreationIntent(intentDirection, own.id, connectionId);
    if (!intent || intent.rejected) return [];
    const created = intent.remoteResult as { id?: unknown; key?: unknown } | undefined;
    return holder('CREATION', intent.integrationId, created ? (isJira ? `#${created.id}` : String(created.key ?? created.id)) : null);
  });

  return {
    record: { system: isJira ? 'jira' : 'fresh', id: own.id, requestedId, title: own.title, connection: connectionRef(input.connectionId) },
    holders,
    overlap: results.filter(rule => rule.enabled && rule.outcome === 'MATCH').length > 1,
    maintenancePaused: maintenanceState(db).paused,
    rules: results
  };
}
