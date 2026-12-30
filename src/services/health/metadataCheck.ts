import type { FieldMapping, FreshConfig, FreshConnection, InboxMetadataItem, IntegrationRule, JiraConnection, MetadataCatalogue, MetadataCatalogueState, MetadataFinding } from '../../types/index.js';
import type { AppDatabase } from '../../db/database.js';
import type { SyncEngine } from '../sync/syncEngine.js';
import { classifySyncError } from '../queue/errorClassifier.js';
import { applyRateLimit, rateLimitedConnections, type RateLimitPause } from '../queue/rateLimitPause.js';
import { choiceLabels, freshFieldOptions, freshProductChoices, freshStatusChoices } from '../setup/autoMapping.js';
import { extractIdAndLabel, findValueMappingEntry, isJiraIssueKeyField, jiraMappedAssignee, jiraMappedPriority, jiraMappedStatus } from '../sync/fieldMappers.js';
import { classifyFreshField, findPreferredFieldMapping, freshTargetField, jiraTargetField, mappingCondition, possibleWriters } from '../sync/fieldMapping.js';
import { shapeJiraFieldValue, type JiraFieldMeta } from '../sync/jiraFieldShaping.js';
import { extractFilterConditions } from '../sync/triggerFilters.js';
import { resolveFreshValueToJiraAccount } from '../sync/userMapping.js';
import { gotNoAnswer } from './connectionDiagnostics.js';

/**
 * Compares a saved rule with the current Jira and Freshworks metadata (JFSHD-161, Project Pitfalls §53): read-only, only
 * the catalogues the rule uses, within a request and a time limit. A finding needs proof from a catalogue that was read;
 * a failed, empty or cut read is a state of that catalogue, never a finding.
 */

/** Provider requests of one check. */
export const MAX_REQUESTS = 60;
/** A check sends no request after this long, and ends the one in flight. */
export const DEADLINE_MS = 120_000;
/** Pages of one Freshworks list, and its page size. */
export const MAX_PAGES = 20;
const PAGE_SIZE = 100;
/** Accounts one request of `/user/bulk` names: the ids go into the URL. */
const USERS_PER_REQUEST = 50;
const CREATE_SCREEN_PAGES = 5;

const TITLES: Record<MetadataCatalogue, string> = {
  jiraProject: 'Jira project and issue types', jiraStatuses: 'Jira workflow statuses', jiraFields: 'Jira fields',
  jiraOptions: 'Jira field options', jiraPriorities: 'Jira priorities', jiraUsers: 'Jira users',
  freshFields: 'Freshworks ticket fields and options', freshAgents: 'Freshworks agents', freshGroups: 'Freshworks groups',
  freshDepartments: 'Freshservice departments', freshCompanies: 'Freshdesk companies', freshWorkspaces: 'Freshservice workspaces'
};

export interface MetadataCheckDeps {
  db: AppDatabase;
  syncEngine: Pick<SyncEngine, 'jiraClientFor' | 'freshClientFor'>;
  rateLimitPause?: RateLimitPause;
  /** Clock in epoch milliseconds; injectable so tests need no real waiting. */
  now?: () => number;
  /** MAX_REQUESTS and DEADLINE_MS unless a test lowers them. */
  maxRequests?: number;
  deadlineMs?: number;
}

export interface MetadataComparison {
  requests: number;
  catalogues: MetadataCatalogueState[];
  findings: MetadataFinding[];
  /** A catalogue was not read for a reason that passes on its own (rate limit, outage, no answer). */
  temporary: boolean;
}

/** A catalogue that was not read; `reason` is fixed text without provider text. */
class NotRead extends Error {
  constructor(readonly reason: string, readonly temporary = false, readonly httpStatus: number | null = null) {
    super(reason);
  }
}

const UNEXPECTED = 'The answer is not what the sync reads.';
const EMPTY = 'The list is empty, which can also mean that the account may see nothing.';

function notRead(error: unknown): NotRead {
  const status = (error as { response?: { status?: number } } | null)?.response?.status ?? null;
  if (status === 429) return new NotRead('The site answered with its rate limit (HTTP 429).', true, status);
  if (status === 401) return new NotRead('The credentials were rejected (HTTP 401).', false, status);
  if (status === 403) return new NotRead('Access was refused (HTTP 403).', false, status);
  if (status !== null && [404, 405, 410, 501].includes(status)) return new NotRead(`The site has no such operation (HTTP ${status}).`, false, status);
  if (status !== null && (status >= 500 || status === 408)) return new NotRead(`The provider answered with a temporary error (HTTP ${status}).`, true, status);
  if (status !== null) return new NotRead(`Unexpected answer (HTTP ${status}).`, false, status);
  if (gotNoAnswer(error)) return new NotRead('The provider did not answer in time, or the network failed.', true);
  // The size limit of diagnosticRead; axios tells it only by the text of its error.
  if (error instanceof Error && error.message.startsWith('maxContentLength size of')) return new NotRead('The answer is too large for a check, so this list was not read.');
  return new NotRead('The request failed with an unexpected error.');
}

/** The requests of one check: both sites share the limit and the deadline. */
interface Budget { sent: number; max: number; signal: AbortSignal }

/** Reads one site, one request after another. A rate limit or an outage ends its reads, not those of the other site. */
class Site {
  private stopped: NotRead | null = null;

  constructor(private readonly deps: MetadataCheckDeps, private readonly connectionId: string, private readonly budget: Budget,
    private readonly client: { diagnosticRead(path: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> }) {}

  async read(path: string, params?: Record<string, unknown>): Promise<unknown> {
    const { rateLimitPause: pause, db } = this.deps;
    if (this.stopped) throw this.stopped;
    if (pause && pause.remainingMs(this.connectionId) > 0) throw this.stopped = new NotRead('The site is rate limited, so it was not asked.', true);
    if (this.budget.sent >= this.budget.max) throw new NotRead(`The check reached its limit of ${this.budget.max} requests.`);
    if (this.budget.signal.aborted) throw new NotRead('The check reached its time limit.', true);
    this.budget.sent++;
    try {
      return await this.client.diagnosticRead(path, params, this.budget.signal);
    } catch (error) {
      const classified = classifySyncError(error);
      if (pause && classified.category === 'RATE_LIMIT') {
        applyRateLimit(pause, db, rateLimitedConnections(error, [this.connectionId]), classified.retryDelaySec ?? 60);
      }
      const reason = notRead(error);
      if (reason.temporary) this.stopped = reason;
      throw reason;
    }
  }

  /** Nothing else is asked: every later read of this site ends with the same reason. */
  stop(reason: NotRead): void {
    this.stopped ??= reason;
  }
}

type Stage = MetadataFinding['stage'];
/** A rule setting that names one entry of a catalogue; `action` replaces the usual advice. */
interface Setting<T = string> { value: T; setting: string; stage: Stage; action?: string }
type Direction = 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const member = (value: unknown, key: string): unknown => isRecord(value) ? value[key] : undefined;
const recordsOf = (value: unknown): Array<Record<string, unknown>> => {
  if (!Array.isArray(value) || !value.every(isRecord)) throw new NotRead(UNEXPECTED);
  return value;
};
const lower = (value: unknown): string => String(value ?? '').trim().toLowerCase();
const blank = (value: unknown): boolean => String(value ?? '').trim() === '';
const quoted = (value: unknown): string => `"${String(value).trim()}"`;
const names = (items: Array<Record<string, unknown>>, key = 'name'): Set<string> => new Set(items.map(item => lower(item[key])));
/** The id a Freshworks id field gets for a value, as normalizeFreshPayload reads it: `12` or `Name (ID: 12)`; null without one. */
const freshId = (value: unknown): number | null => {
  const text = String(value ?? '').trim();
  const id = Number(/^\d+$/.test(text) ? text : extractIdAndLabel(text).id ?? NaN);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};
/** Every text inside a `choices` value, nested levels and object keys included: more than the options, never fewer. */
function choiceTexts(choices: unknown, into = new Set<string>()): Set<string> {
  if (typeof choices === 'string') into.add(lower(choices));
  else if (Array.isArray(choices)) choices.forEach(item => choiceTexts(item, into));
  else if (isRecord(choices)) for (const [key, value] of Object.entries(choices)) { into.add(lower(key)); choiceTexts(value, into); }
  return into;
}

/**
 * Attributes of a ticket that are not in the form field catalogue of either product. A mapping or filter can read them
 * without `custom_fields.`, so their absence from the catalogue says nothing.
 */
const TICKET_ATTRIBUTES = new Set(['id', 'name', 'phone', 'subject', 'title', 'description', 'description_text', 'structured_description', 'deleted', 'spam',
  'is_escalated', 'escalated', 'fr_escalated', 'nr_escalated', 'due_by', 'fr_due_by', 'nr_due_by', 'created_at', 'updated_at', 'cc_emails', 'fwd_emails', 'reply_cc_emails',
  'ticket_cc_emails', 'to_emails', 'support_email', 'email_config_id', 'requested_for_id', 'requester', 'company', 'stats', 'attachments',
  'facebook_id', 'twitter_id', 'unique_external_id', 'association_type', 'associated_tickets_count', 'associated_tickets_list', 'form_id', 'internal_agent_id',
  'internal_group_id', 'sla_policy_id', 'applied_business_hours', 'created_within_business_hours', 'resolution_notes_html', 'planned_start_date',
  'planned_end_date', 'planned_effort', 'approval_status', 'approval_status_name', 'tasks_dependency_type', 'sentiment_score', 'initial_sentiment_score']);

/**
 * What of a rule names provider metadata, as the engine uses it: only the directions the rule syncs, and only the row that
 * wins where several compete. A value the engine writes must be usable; one it only compares with must merely exist, so a
 * disabled option or a user who left is fine there: old records still hold it, and removing its row would break them.
 */
class RuleSettings {
  /** `moves`: Freshworks -> Jira moves issues into it, so the workflow of the rule's issue type must have it. */
  readonly statuses: Array<Setting & { moves: boolean }> = [];
  readonly jiraFields: Setting[] = [];
  readonly jiraOptions: Array<Setting & { field: string; written: boolean }> = [];
  readonly priorities: Array<Setting & { written: boolean }> = [];
  readonly jiraUsers: Setting[] = [];
  readonly freshFields: Setting[] = [];
  readonly freshStatuses: Setting<number>[] = [];
  readonly freshOptions: Array<Setting & { field: string }> = [];
  readonly agents: Setting<number>[] = [];
  readonly groups: Setting<number>[] = [];
  readonly departments: Setting<number>[] = [];
  readonly companies: Setting<number>[] = [];

  constructor(private readonly rule: IntegrationRule) {
    const toFresh = rule.direction !== 'FRESH_TO_JIRA';
    const toJira = rule.direction !== 'JIRA_TO_FRESH';
    this.statusRows();
    this.priorityRows();
    this.fieldRows();

    if (toJira) {
      for (const row of rule.jiraTransitionFields ?? []) {
        const setting = `Transition field ${row.field} (${row.jiraStatus})`;
        this.statuses.push({ value: row.jiraStatus, setting, stage: 'statuses', moves: true });
        this.jiraField(row.field, setting, 'statuses');
      }
      for (const path of rule.jiraTransitionPaths ?? []) {
        for (const status of [path.jiraStatus, ...path.via]) {
          this.statuses.push({ value: status, setting: `Transition path to ${path.jiraStatus}`, stage: 'statuses', moves: true });
        }
      }
    }
    for (const code of rule.freshClosedStatuses ?? []) this.freshStatuses.push({ value: code, setting: 'Closed statuses', stage: 'statuses' });
    if (toFresh) for (const row of rule.freshResolveFields ?? []) this.freshField(row.field, `Field on resolve / close ${row.field}`, 'statuses');
    if (rule.onRemoteDelete === 'CLOSE_COUNTERPART') {
      const { jiraStatus, freshStatus } = rule.remoteDeleteClose ?? {};
      if (toJira && jiraStatus) this.statuses.push({ value: jiraStatus, setting: 'Status after a deletion', stage: 'features', moves: true });
      if (toFresh && freshStatus) this.freshStatuses.push({ value: freshStatus, setting: 'Status after a deletion', stage: 'features' });
    }

    this.jiraField(rule.jiraCustomFieldForTicketId, 'Jira field for the ticket ID', 'features');
    this.freshField(rule.freshCustomFieldForIssueKey, 'Freshworks field for the issue key', 'features');
    this.freshField(rule.issueLinking?.freshCustomFieldForJiraLink, 'Freshworks field for the Jira link', 'features');
    if (toFresh) for (const { field } of extractFilterConditions(rule.triggerFilters?.jiraFilters)) this.jiraField(field, `Jira filter on ${field}`, 'filters');
    if (toJira) for (const { field } of extractFilterConditions(rule.triggerFilters?.freshFilters)) this.freshField(field, `Freshworks filter on ${field}`, 'filters');

    this.userRows(toFresh, toJira);
    if (rule.freshGroupId) this.groups.push({ value: rule.freshGroupId, setting: 'Freshworks group', stage: 'general' });
    if (rule.freshDepartmentId) this.departments.push({ value: rule.freshDepartmentId, setting: 'Freshservice department', stage: 'general' });
    // The company only matches incoming tickets; the group and the department are also set on new ones.
    if (toJira && rule.freshCompanyId) this.companies.push({ value: rule.freshCompanyId, setting: 'Freshdesk company', stage: 'general' });
  }

  private syncs(direction: Direction, own?: string): boolean {
    const opposite = direction === 'JIRA_TO_FRESH' ? 'FRESH_TO_JIRA' : 'JIRA_TO_FRESH';
    return this.rule.direction !== opposite && own !== opposite;
  }

  /**
   * Whether a field mapping replaces the status rows, the priority rows or the fallback user of a direction, as
   * resolveJiraToFreshValues and resolveFreshToJiraValues decide.
   */
  private owned(direction: Direction, jiraField: 'status' | 'priority' | 'assignee'): boolean {
    return Boolean(findPreferredFieldMapping(this.rule.fieldMappings, direction, false, mapping => {
      if (direction === 'FRESH_TO_JIRA') return jiraTargetField(mapping.jiraField) === jiraField;
      const target = classifyFreshField(mapping.freshField);
      return target.kind === 'standard' && target.key === (jiraField === 'assignee' ? 'responder_id' : jiraField);
    }));
  }

  /**
   * Per direction the first row with a Jira name or a Freshworks code is the one used. Jira -> Freshworks a row may name
   * any status of the project, since a linked issue can change its type, and the creation default counts whatever its Jira
   * status is.
   */
  private statusRows(): void {
    const { statusMappings: rows } = this.rule;
    const [forward, backward] = [!this.owned('JIRA_TO_FRESH', 'status'), !this.owned('FRESH_TO_JIRA', 'status')];
    const reads = rows.map(row => forward && this.syncs('JIRA_TO_FRESH', row.direction));
    const moves = rows.map(row => backward && this.syncs('FRESH_TO_JIRA', row.direction));
    const first = rows.findIndex((row, index) => reads[index] && row.isCreationDefault);
    rows.forEach((row, index) => {
      const isDefault = index === first;
      const read = reads[index] && !rows.some((other, at) => at < index && reads[at] && lower(other.jiraStatus) === lower(row.jiraStatus));
      const moved = moves[index] && !rows.some((other, at) => at < index && moves[at] && Number(other.freshStatus) === Number(row.freshStatus));
      if (!isDefault && !read && !moved) return;
      const at = { setting: `Status row ${index + 1} (${row.jiraStatus} ⟷ ${row.freshStatus})`, stage: 'statuses' as const };
      if (!blank(row.jiraStatus) && (moved || (read && !isDefault))) {
        this.statuses.push({ value: row.jiraStatus, ...at, moves: moved,
          ...(isDefault && { action: 'Choose another Jira status in this row; keep the row, because new tickets get its Freshworks status' }) });
      }
      this.freshStatuses.push({ value: Number(row.freshStatus), ...at });
    });
  }

  private priorityRows(): void {
    const { priorityMappings: rows } = this.rule;
    const [forward, backward] = [!this.owned('JIRA_TO_FRESH', 'priority'), !this.owned('FRESH_TO_JIRA', 'priority')];
    const reads = rows.map(row => forward && this.syncs('JIRA_TO_FRESH', row.direction));
    const writes = rows.map(row => backward && this.syncs('FRESH_TO_JIRA', row.direction));
    rows.forEach((row, index) => {
      const read = reads[index] && !rows.some((other, at) => at < index && reads[at] && lower(other.jiraPriority) === lower(row.jiraPriority));
      const written = writes[index] && !rows.some((other, at) => at < index && writes[at] && Number(other.freshPriority) === Number(row.freshPriority));
      if ((read || written) && !blank(row.jiraPriority)) {
        this.priorities.push({ value: row.jiraPriority, setting: `Priority row ${index + 1} (${row.jiraPriority} ⟷ ${row.freshPriority})`, stage: 'priorities', written });
      }
    });
  }

  /** Only the user a row writes: the first row of an agent gives the Jira account, the first row of a Jira user the agent. */
  private userRows(toFresh: boolean, toJira: boolean): void {
    const { userMappings: rows = [], fallbackJiraAccountId, fallbackFreshUserId } = this.rule.userSync ?? {};
    rows.forEach((user, index) => {
      const earlier = rows.slice(0, index);
      const at = { setting: `User mapping ${index + 1} (${user.jiraDisplayName || user.jiraEmail || user.jiraAccountId} ⟷ ${user.freshName || user.freshEmail || user.freshUserId})`, stage: 'features' as const };
      // Jira refuses the whole request for a blank account id.
      if (toJira && !blank(user.jiraAccountId) && !earlier.some(other => Number(other.freshUserId) === Number(user.freshUserId))) {
        this.jiraUsers.push({ value: user.jiraAccountId, ...at });
      }
      if (toFresh && user.freshUserId && !earlier.some(other => other.jiraAccountId === user.jiraAccountId || (!blank(user.jiraEmail) && lower(other.jiraEmail) === lower(user.jiraEmail)))) {
        this.agents.push({ value: Number(user.freshUserId), ...at });
      }
    });
    if (toJira && fallbackJiraAccountId && !this.owned('FRESH_TO_JIRA', 'assignee')) {
      this.jiraUsers.push({ value: fallbackJiraAccountId, setting: 'Fallback Jira user', stage: 'features' });
    }
    if (toFresh && fallbackFreshUserId && !this.owned('JIRA_TO_FRESH', 'assignee')) {
      this.agents.push({ value: Number(fallbackFreshUserId), setting: 'Fallback Freshworks agent', stage: 'features' });
    }
  }

  /** The field rows that write in a direction, on create or on update: `possibleWriters` of each field (mapCustomFieldsJiraToFresh, mapCustomFieldsFreshToJira). */
  private writers(direction: Direction): Set<number> {
    const targetOf = (mapping: FieldMapping): string =>
      direction === 'JIRA_TO_FRESH' ? freshTargetField(mapping.freshField) : jiraTargetField(mapping.jiraField).replace(/^title$/, 'summary');
    const rows = this.rule.fieldMappings.filter(mapping => this.syncs(direction, mapping.direction) && !(direction === 'FRESH_TO_JIRA' && isJiraIssueKeyField(mapping.jiraField)));
    const used = new Set<FieldMapping>();
    for (const target of new Set(rows.map(targetOf))) {
      for (const isCreate of [true, false]) for (const mapping of possibleWriters(rows, direction, isCreate, m => targetOf(m) === target)) used.add(mapping);
    }
    return new Set(this.rule.fieldMappings.flatMap((mapping, index) => used.has(mapping) ? [index] : []));
  }

  private fieldRows(): void {
    const [forward, backward] = [this.writers('JIRA_TO_FRESH'), this.writers('FRESH_TO_JIRA')];
    // A ticket moved to another workspace can take a group the rule's own workspace does not list.
    const movesWorkspace = this.rule.fieldMappings.some((mapping, index) => forward.has(index) && freshTargetField(mapping.freshField) === 'standard.workspace_id');
    this.rule.fieldMappings.forEach((mapping, index) => {
      const [toFresh, toJira] = [forward.has(index), backward.has(index)];
      if (!toFresh && !toJira) return;
      const row = `Field row ${index + 1} (${mapping.jiraField} ⟷ ${mapping.freshField})`;
      this.jiraField(mapping.jiraField, row, 'fields');
      this.freshField(mapping.freshField, row, 'fields');
      if (toFresh) for (const { field } of extractFilterConditions(mappingCondition(mapping, 'JIRA_TO_FRESH'))) this.jiraField(field, `${row}, condition on ${field}`, 'fields');
      if (toJira) for (const { field } of extractFilterConditions(mappingCondition(mapping, 'FRESH_TO_JIRA'))) this.freshField(field, `${row}, condition on ${field}`, 'fields');

      const options = mapping.valueMapping ?? [];
      options.forEach((option, position) => {
        // The Freshworks side is `to`, unless only `from` has a labelled id (findValueMappingEntry).
        const reversed = Boolean(extractIdAndLabel(option.from).id) && !extractIdAndLabel(option.to).id;
        const [jiraValue, freshValue] = reversed ? [option.to, option.from] : [option.from, option.to];
        const wins = (value: string, direction: Direction) => findValueMappingEntry(extractIdAndLabel(value).id ?? value, options, direction)?.index === position;
        const writesFresh = toFresh && wins(jiraValue, 'JIRA_TO_FRESH');
        const writesJira = toJira && wins(freshValue, 'FRESH_TO_JIRA');
        if (!writesFresh && !writesJira) return;
        const at = { setting: `${row}, option ${quoted(jiraValue)} ⟷ ${quoted(freshValue)}`, stage: 'fields' as const };
        if (!blank(jiraValue)) this.jiraOption(mapping.jiraField, jiraValue, at, writesJira);
        if (!blank(freshValue)) this.freshOption(freshTargetField(mapping.freshField), freshValue, at, writesFresh, movesWorkspace);
      });
    });
  }

  private jiraOption(jiraField: string, value: string, at: { setting: string; stage: Stage }, written: boolean): void {
    const field = jiraTargetField(jiraField);
    // Freshworks -> Jira every property of these is written as the field; read, `status.id` or `status.statusCategory.key` holds no name.
    const property = jiraField.trim().replace(/^fields\./, '').split('.').slice(1).join('.') || 'name';
    if (field === 'status') {
      if (written || property === 'name') this.statuses.push({ value: jiraMappedStatus(value) ?? value, ...at, moves: written });
    } else if (field === 'priority') {
      const priority = jiraMappedPriority(value);
      if (priority && (written || property === 'name' || property === 'id')) this.priorities.push({ value: 'id' in priority ? priority.id : priority.name, ...at, written });
    } else if (field === 'assignee') {
      const accountId = resolveFreshValueToJiraAccount(value, this.rule) ?? jiraMappedAssignee(value)?.accountId;
      if (written && accountId) this.jiraUsers.push({ value: accountId, ...at });
    } else this.jiraOptions.push({ value, field: field.split('.')[0], ...at, written });
  }

  private freshOption(field: string, value: string, at: { setting: string; stage: Stage }, written: boolean, movesWorkspace: boolean): void {
    const id = freshId(value);
    const ids = { 'standard.group_id': movesWorkspace ? null : this.groups, 'standard.department_id': this.departments, 'standard.company_id': this.companies,
      'standard.status': this.freshStatuses, 'standard.responder_id': written ? this.agents : null }[field];
    // An id field without an id in the row never worked, so it is not drift; the rule editor warns about it.
    if (ids !== undefined) { if (ids && id !== null) ids.push({ value: id, ...at }); }
    else this.freshOptions.push({ value, field, ...at });
  }

  /** Only custom fields: Jira's own do not disappear. */
  private jiraField(field: string | undefined, setting: string, stage: Stage): void {
    const id = /^(?:fields\.)?(customfield_\d+)/i.exec(field?.trim() ?? '')?.[1];
    if (id) this.jiraFields.push({ value: id.toLowerCase(), setting, stage });
  }

  private freshField(field: string | undefined, setting: string, stage: Stage): void {
    if (blank(field)) return;
    const { kind, key } = classifyFreshField(field!);
    if (kind === 'standard') return;
    // With `custom_fields.` too: a read falls back to the ticket's own attribute (locateFieldValue).
    // A ticket is read without its conversations (JFSHD-197), so a path into them holds nothing either.
    if ((!TICKET_ATTRIBUTES.has(lower(key)) && !key.includes('.')) || lower(key).startsWith('conversations.')) this.freshFields.push({ value: key, setting, stage });
  }
}

/** What one catalogue proved; `partial` names what it left open. */
interface Compared { findings: MetadataFinding[]; partial?: string | null }

/** Compares the rule with the metadata of its two sites. Never throws for a provider failure: it is the state of a catalogue. */
export async function compareRuleMetadata(deps: MetadataCheckDeps, rule: IntegrationRule, jiraConnection: JiraConnection, freshConnection: FreshConnection,
  stop?: AbortSignal): Promise<MetadataComparison> {
  const now = deps.now ?? Date.now;
  const timeout = AbortSignal.timeout(deps.deadlineMs ?? DEADLINE_MS);
  const budget: Budget = { sent: 0, max: deps.maxRequests ?? MAX_REQUESTS, signal: stop ? AbortSignal.any([stop, timeout]) : timeout };
  const settings = new RuleSettings(rule);
  const catalogues: MetadataCatalogueState[] = [];
  const findings: MetadataFinding[] = [];
  let temporary = false;

  const examine = async (catalogue: MetadataCatalogue, needed: boolean, compare: () => Promise<Compared>): Promise<void> => {
    if (!needed) return;
    try {
      const compared = await compare();
      findings.push(...compared.findings);
      catalogues.push({ catalogue, title: TITLES[catalogue], status: compared.partial ? 'PARTIAL' : 'CHECKED', reason: compared.partial ?? null,
        readAt: new Date(now()).toISOString() });
    } catch (error) {
      if (!(error instanceof NotRead)) throw error;
      temporary ||= error.temporary;
      catalogues.push({ catalogue, title: TITLES[catalogue], status: 'NOT_CHECKED', reason: error.reason, readAt: null });
    }
  };
  const finding = (catalogue: MetadataCatalogue, { setting, stage }: { setting: string; stage: Stage }, message: string, action: string): MetadataFinding =>
    ({ catalogue, setting, message, action, stage });

  await compareJira(new Site(deps, jiraConnection.id, budget, deps.syncEngine.jiraClientFor(jiraConnection.id, jiraConnection.config)),
    rule, settings, Boolean(jiraConnection.config.cloudId), examine, finding);
  await compareFresh(new Site(deps, freshConnection.id, budget, deps.syncEngine.freshClientFor(freshConnection.id, freshConnection.config)),
    rule, settings, freshConnection.config.platform, examine, finding);
  return { requests: budget.sent, catalogues, findings, temporary };
}

type Examine = (catalogue: MetadataCatalogue, needed: boolean, compare: () => Promise<Compared>) => Promise<void>;
type Finding = (catalogue: MetadataCatalogue, at: { setting: string; stage: Stage }, message: string, action: string) => MetadataFinding;

async function compareJira(site: Site, rule: IntegrationRule, settings: RuleSettings, gateway: boolean, examine: Examine, finding: Finding): Promise<void> {
  // Jira answers a request with rejected credentials as an anonymous one: 404 for the project and a field list without
  // custom fields. So nothing it does not show counts before it accepted the sign-in. The API gateway refuses instead, and
  // answers 401 also for a scope the token lacks.
  try {
    await site.read('/rest/api/3/myself');
  } catch (error) {
    if (!(error instanceof NotRead)) throw error;
    if (!(gateway && error.httpStatus === 401)) site.stop(error);
  }

  const key = rule.jiraProjectKey;
  const path = `/rest/api/3/project/${encodeURIComponent(key)}`;
  let issueTypes: Array<Record<string, unknown>> | null = null;
  await examine('jiraProject', true, async () => {
    let project: unknown;
    try {
      project = await site.read(path);
    } catch (error) {
      if (!(error instanceof NotRead) || error.httpStatus !== 404) throw error;
      return { findings: [finding('jiraProject', { setting: 'Jira project', stage: 'general' },
        `Jira shows no project ${key}: it was deleted, or the account may no longer browse it.`,
        'Choose another project, or give the account the Browse projects permission')] };
    }
    const types = recordsOf(member(project, 'issueTypes'));
    issueTypes = types;
    const found: MetadataFinding[] = [];
    const current = member(project, 'key');
    if (typeof current === 'string' && lower(current) !== lower(key)) {
      found.push(finding('jiraProject', { setting: 'Jira project', stage: 'general' }, `The key of project ${key} is now ${current}, so its new issues do not match this rule.`, 'Choose the project again'));
    }
    if (!blank(rule.jiraIssueType) && !names(types).has(lower(rule.jiraIssueType))) {
      found.push(finding('jiraProject', { setting: 'Issue type', stage: 'general' }, `Project ${key} has no issue type ${quoted(rule.jiraIssueType)}.`, 'Choose an issue type of the project'));
    }
    const subtask = rule.subtaskSync?.jiraSubtaskTypeName || 'Sub-task';
    if (rule.subtaskSync?.enabled && rule.direction !== 'JIRA_TO_FRESH' && rule.subtaskSync.direction !== 'JIRA_TO_FRESH' && !names(types).has(lower(subtask))) {
      found.push(finding('jiraProject', { setting: 'Sub-task type', stage: 'features' }, `Project ${key} has no issue type ${quoted(subtask)}.`, 'Enter a sub-task type of the project'));
    }
    return { findings: found };
  });
  const typesOrStop = (): Array<Record<string, unknown>> => {
    if (!issueTypes) throw new NotRead(`Project ${key} could not be read.`);
    return issueTypes;
  };

  await examine('jiraStatuses', settings.statuses.length > 0, async () => {
    typesOrStop();
    const list = recordsOf(await site.read(`${path}/statuses`));
    if (!list.length) throw new NotRead(EMPTY);
    const inProject = new Set(list.flatMap(type => [...names(recordsOf(type.statuses))]));
    const own = list.find(type => lower(type.name) === lower(rule.jiraIssueType));
    const inType = own ? names(recordsOf(own.statuses)) : inProject;
    return { findings: settings.statuses.flatMap(status => {
      if (!inProject.has(lower(status.value))) {
        return [finding('jiraStatuses', status, `Project ${key} has no status ${quoted(status.value)}.`, status.action ?? 'Choose a status of the project, or remove the setting')];
      }
      return status.moves && !inType.has(lower(status.value))
        ? [finding('jiraStatuses', status, `The workflow of ${rule.jiraIssueType} has no status ${quoted(status.value)}, so no transition leads to it.`, status.action ?? 'Choose a status of the workflow, or remove the setting')] : [];
    }) };
  });

  await examine('jiraFields', settings.jiraFields.length > 0, async () => {
    const list = recordsOf(await site.read('/rest/api/3/field'));
    if (!list.length) throw new NotRead(EMPTY);
    const ids = names(list, 'id');
    return { findings: settings.jiraFields.filter(field => !ids.has(field.value)).map(field => finding('jiraFields', field,
      `Jira shows no field ${field.value}: it was deleted, or no project the account can browse uses it.`, 'Choose another Jira field, or remove the setting')) };
  });

  let screen: ReturnType<typeof readCreateScreen> | undefined;
  const createScreen = (): ReturnType<typeof readCreateScreen> => {
    const type = typesOrStop().find(item => lower(item.name) === lower(rule.jiraIssueType));
    if (!type) throw new NotRead(`Project ${key} has no issue type ${quoted(rule.jiraIssueType)}.`);
    return screen ??= readCreateScreen(site, `/rest/api/3/issue/createmeta/${encodeURIComponent(key)}/issuetypes/${encodeURIComponent(String(type.id))}`);
  };

  await examine('jiraOptions', settings.jiraOptions.length > 0, async () => {
    const { fields, complete } = await createScreen();
    const open = new Set<string>();
    const found = settings.jiraOptions.flatMap(option => {
      const meta = fields.get(option.field.toLowerCase());
      if (!meta) {
        // Another system field takes any text, so there is nothing to check.
        if (/^customfield_|^(?:components|versions|fixVersions)$/.test(option.field)) open.add(option.field);
        return [];
      }
      return offersOption(meta, option, rule) ? [] : [finding('jiraOptions', option, `${meta.name || option.field} no longer offers ${quoted(option.value)} in Jira.`, 'Choose another option, or remove the row')];
    });
    return { findings: found, partial: open.size ? `${complete ? `Not on the create screen of ${rule.jiraIssueType}` : 'Not on the part of the create screen that was read'}, so the options were not checked: ${[...open].join(', ')}.` : null };
  });

  await examine('jiraPriorities', settings.priorities.length > 0, async () => {
    const list = recordsOf(await site.read('/rest/api/3/priority'));
    if (!list.length) throw new NotRead(EMPTY);
    const known = (priorities: Array<Record<string, unknown>>) => new Set([...names(priorities), ...names(priorities, 'id')]);
    const onSite = known(list);
    const written = settings.priorities.some(priority => priority.written && onSite.has(lower(priority.value)));
    // The priority scheme of the project limits what can be written; the site list ignores it. The create screen shows it
    // with the rights the sync has, while /priority/search needs a scope that a scoped API token may lack.
    const offered = written ? (await createScreen()).fields.get('priority')?.allowedValues : undefined;
    const inProject = offered?.length ? known(recordsOf(offered)) : null;
    return {
      findings: settings.priorities.flatMap(priority => {
        const problem = !onSite.has(lower(priority.value)) ? `Jira has no priority ${quoted(priority.value)}.`
          : priority.written && inProject && !inProject.has(lower(priority.value)) ? `Project ${key} does not offer the priority ${quoted(priority.value)} for ${rule.jiraIssueType}.` : null;
        return problem ? [finding('jiraPriorities', priority, problem, 'Choose another priority, or remove the row')] : [];
      }),
      partial: written && !inProject ? `No priorities were found on the create screen of ${rule.jiraIssueType}, so whether project ${key} offers them was not checked.` : null
    };
  });

  await examine('jiraUsers', settings.jiraUsers.length > 0, async () => {
    const wanted = [...new Set(settings.jiraUsers.map(user => user.value))];
    const users = new Map<string, Record<string, unknown>>();
    for (let start = 0; start < wanted.length; start += USERS_PER_REQUEST) {
      const query = wanted.slice(start, start + USERS_PER_REQUEST).map(id => `accountId=${encodeURIComponent(id)}`).join('&');
      const values = member(await site.read(`/rest/api/3/user/bulk?maxResults=${USERS_PER_REQUEST}&${query}`), 'values');
      if (!Array.isArray(values)) throw new NotRead(UNEXPECTED);
      if (!values.length) throw new NotRead(EMPTY);
      // Jira answers null in the place of an account it does not know.
      for (const user of values) if (isRecord(user)) users.set(String(user.accountId), user);
    }
    return { findings: settings.jiraUsers.flatMap(setting => {
      const user = users.get(setting.value);
      if (user && user.active !== false) return [];
      return [finding('jiraUsers', setting, user ? 'The Jira account is deactivated.' : 'Jira has no such account, or the account of the connection may not see it.', 'Choose an active Jira user, or remove the setting')];
    }) };
  });
}

/** The create screen fields by lower-case id; `complete` is false when the page limit cut the read. */
async function readCreateScreen(site: Site, path: string): Promise<{ fields: Map<string, JiraFieldMeta>; complete: boolean }> {
  const fields = new Map<string, JiraFieldMeta>();
  let startAt = 0;
  for (let page = 0; page < CREATE_SCREEN_PAGES; page++) {
    const data = await site.read(path, { startAt, maxResults: 200 });
    const list = recordsOf(member(data, 'fields') ?? member(data, 'values'));
    if (!list.length && page === 0) throw new NotRead('The create screen has no fields, usually because the account may not create issues of this type.');
    for (const field of list) fields.set(lower(field.fieldId ?? field.key), field as JiraFieldMeta);
    startAt += list.length;
    if (!list.length || member(data, 'isLast') === true || startAt >= Number(member(data, 'total') ?? Infinity)) return { fields, complete: true };
  }
  return { fields, complete: false };
}

/**
 * Whether a field with a list of allowed values has this one, by the decision of the write (shapeJiraFieldValue), which
 * refuses a disabled option; one the engine only reads may be disabled. True for a field without a list.
 */
function offersOption(meta: JiraFieldMeta, { value, written }: { value: string; written: boolean }, rule: IntegrationRule): boolean {
  const type = meta.schema?.type === 'array' ? meta.schema.items : meta.schema?.type;
  if (!meta.allowedValues?.length || !['option', 'option-with-child', 'component', 'version'].includes(String(type))) return true;
  if (type === 'option-with-child' && choiceTexts(meta.allowedValues).has(lower(value))) return true;
  const allowedValues = written ? meta.allowedValues : meta.allowedValues.map(option => ({ ...option, disabled: false }));
  return !('skip' in shapeJiraFieldValue({ ...meta, allowedValues, schema: { ...meta.schema, type } }, value, rule));
}

async function compareFresh(site: Site, rule: IntegrationRule, settings: RuleSettings, platform: FreshConfig['platform'], examine: Examine, finding: Finding): Promise<void> {
  const desk = platform === 'freshdesk';
  const workspace = !desk && rule.freshWorkspaceId ? { workspace_id: rule.freshWorkspaceId } : {};
  // Freshservice's own two types are always there.
  const ticketType = rule.freshTicketType?.trim() && (desk || !['incident', 'service request'].includes(lower(rule.freshTicketType))) ? rule.freshTicketType.trim() : null;

  await examine('freshFields', settings.freshFields.length + settings.freshStatuses.length + settings.freshOptions.length > 0 || Boolean(ticketType || rule.freshProductId), async () => {
    const data = await readTicketFields(site, desk, workspace);
    const byName = new Map<string, Record<string, unknown>>();
    for (const field of data) {
      const nested = [field.nested_fields, field.nested_ticket_fields, field.dependent_fields].flatMap(list => Array.isArray(list) ? list.filter(isRecord) : []);
      // A level of a nested field takes the options of its parent field.
      for (const level of nested) byName.set(lower(level.name), { ...level, choices: field.choices });
      byName.set(lower(field.name), field);
    }
    const found = settings.freshFields.filter(field => !byName.has(lower(field.value))).map(field =>
      finding('freshFields', field, `Freshworks has no ticket field ${field.value}.`, 'Choose another Freshworks field, or remove the setting'));

    const statuses = new Set(freshStatusChoices(data).map(status => status.id));
    if (statuses.size) {
      found.push(...settings.freshStatuses.filter(status => !statuses.has(status.value)).map(status =>
        finding('freshFields', status, `Freshworks has no status with the code ${status.value}.`, 'Choose another Freshworks status, or remove the setting')));
    }
    const products = new Set(freshProductChoices(data).map(product => product.id));
    if (rule.freshProductId && products.size && !products.has(rule.freshProductId)) {
      found.push(finding('freshFields', { setting: 'Freshdesk product', stage: 'general' }, `Freshdesk has no product with the ID ${rule.freshProductId}.`, 'Choose another product'));
    }
    const types = choiceTexts(byName.get('ticket_type')?.choices);
    if (ticketType && types.size && !types.has(lower(ticketType))) {
      found.push(finding('freshFields', { setting: 'Ticket type', stage: 'general' }, `Freshworks has no ticket type ${quoted(ticketType)}.`, 'Choose another ticket type'));
    }
    const coded = freshFieldOptions(data);
    for (const option of settings.freshOptions) {
      const [kind, key] = [option.field.split('.')[0], option.field.slice(option.field.indexOf('.') + 1)];
      const offered = kind === 'standard' ? offersStandard(key, option.value, byName, coded) : offersCustom(byName.get(lower(key)), option.value);
      if (!offered) found.push(finding('freshFields', option, `${key} no longer offers ${quoted(option.value)} in Freshworks.`, 'Choose another option, or remove the row'));
    }
    return { findings: found };
  });

  const byId = (catalogue: MetadataCatalogue, wanted: Setting<number>[], path: string, scope: Record<string, unknown>,
    problem: (entry: Record<string, unknown> | undefined, id: number) => string | null, action: string) => examine(catalogue, wanted.length > 0, async () => {
    const { entries, complete } = await readEntries(site, path, new Set(wanted.map(item => item.value)), scope);
    const open = complete ? [] : wanted.filter(item => !entries.has(item.value));
    return {
      findings: wanted.filter(item => !open.includes(item)).flatMap(item => {
        const message = problem(entries.get(item.value), item.value);
        return message ? [finding(catalogue, item, message, action)] : [];
      }),
      partial: open.length ? `Only the first ${MAX_PAGES} pages of ${PAGE_SIZE} were read, so this could not be confirmed: ${[...new Set(open.map(item => item.setting))].join('; ')}.` : null
    };
  });
  const absent = (what: string) => (entry: Record<string, unknown> | undefined, id: number) =>
    entry ? null : `${desk ? 'Freshdesk' : 'Freshservice'} shows no ${what} with the ID ${id}: it was deleted, or the agent of the connection may not see it.`;

  // Freshservice lists deactivated agents with `active: false`. On Freshdesk `contact.active` only says that the e-mail
  // address was verified, so there only `deactivated` counts.
  await byId('freshAgents', settings.agents, 'agents', {}, (agent, id) => !agent ? absent('agent')(agent, id)
    : (desk ? agent.deactivated === true : agent.active === false) ? 'The Freshworks agent is deactivated.' : null, 'Choose an active agent, or remove the setting');
  await byId('freshGroups', settings.groups, 'groups', workspace, absent('group'), 'Choose another group, or remove the setting');
  if (desk) await byId('freshCompanies', settings.companies, 'companies', {}, absent('company'), 'Choose another company, or remove the setting');
  else {
    await byId('freshDepartments', settings.departments, 'departments', {}, absent('department'), 'Choose another department, or remove the setting');
    await byId('freshWorkspaces', rule.freshWorkspaceId ? [{ value: rule.freshWorkspaceId, setting: 'Freshservice workspace', stage: 'general' }] : [],
      'workspaces', {}, absent('workspace'), 'Choose another workspace');
  }
}

/** The ticket fields, from the path the sync reads and, when a site has not got it (404), from the other one. */
async function readTicketFields(site: Site, desk: boolean, scope: Record<string, unknown>): Promise<Array<Record<string, unknown>>> {
  const paths = desk ? ['/api/v2/ticket_fields', '/api/v2/ticket_form_fields'] : ['/api/v2/ticket_form_fields', '/api/v2/ticket_fields'];
  let data: unknown;
  try {
    data = await site.read(paths[0], scope);
  } catch (error) {
    if (!(error instanceof NotRead) || error.httpStatus !== 404) throw error;
    data = await site.read(paths[1], scope);
  }
  const list = recordsOf(Array.isArray(data) ? data : member(data, 'ticket_fields'));
  if (!list.length) throw new NotRead(EMPTY);
  return list;
}

/** Fields of the form catalogue that hold the options of a standard ticket key, where the names differ. */
const OPTION_FIELDS: Record<string, string> = { type: 'ticket_type', product_id: 'product', sub_category: 'category', item_category: 'category' };
const CODED_KEYS = ['priority', 'urgency', 'impact', 'source', 'product_id'];

function offersStandard(key: string, value: string, byName: Map<string, Record<string, unknown>>, options: Record<string, string[]>): boolean {
  const name = OPTION_FIELDS[key] ?? key;
  if (!CODED_KEYS.includes(key)) return offersCustom(byName.get(name), value);
  const codes = (options[name] ?? []).map(freshId).filter(id => id !== null);
  const id = freshId(value);
  return !codes.length || id === null || codes.includes(id);
}

/** True as well for a field that is not there (its own finding) or takes any text. */
function offersCustom(field: Record<string, unknown> | undefined, value: string): boolean {
  if (!field || !choiceLabels(field.choices).length) return true;
  const texts = choiceTexts(field.choices);
  return texts.has(lower(value)) || texts.has(lower(extractIdAndLabel(value).label ?? value));
}

/**
 * The entries of a Freshworks list with the wanted ids. Reads on until all were seen, a page brings nothing new (a short
 * page is not the end: a site can give fewer entries than asked for) or the page limit, which leaves the rest open.
 */
async function readEntries(site: Site, name: string, wanted: Set<number>, scope: Record<string, unknown>): Promise<{ entries: Map<number, Record<string, unknown>>; complete: boolean }> {
  const entries = new Map<number, Record<string, unknown>>();
  for (let page = 1; page <= MAX_PAGES; page++) {
    const data = await site.read(`/api/v2/${name}`, { page, per_page: PAGE_SIZE, ...scope });
    const list = recordsOf(Array.isArray(data) ? data : member(data, name));
    if (!list.length && page === 1) throw new NotRead(EMPTY);
    const before = entries.size;
    for (const entry of list) entries.set(Number(entry.id), entry);
    if (entries.size === before || [...wanted].every(id => entries.has(id))) return { entries, complete: true };
  }
  return { entries, complete: false };
}

/** The enabled rules whose current check has findings, by name: the health problems and the Inbox group. Reads SQLite only. */
export function metadataItems(db: AppDatabase, rules: IntegrationRule[]): InboxMetadataItem[] {
  const checks = db.listMetadataChecks();
  return rules.flatMap((rule): InboxMetadataItem[] => {
    const stored = checks.get(rule.id);
    if (!rule.enabled || !stored?.current || !stored.check.findings.length) return [];
    return [{ integrationId: rule.id, integrationName: rule.name, checkedAt: stored.check.checkedAt, findings: stored.check.findings,
      incomplete: stored.check.catalogues.filter(state => state.status !== 'CHECKED') }];
  }).sort((a, b) => a.integrationName.localeCompare(b.integrationName));
}
