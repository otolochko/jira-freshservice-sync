import crypto from 'node:crypto';
import { connectionSiteKey, type AppDatabase, type ManualLinkSeed } from '../../db/database.js';
import type { SyncEngine } from './syncEngine.js';
import type { FreshAttachment, FreshTicket, IntegrationRule, JiraIssue, SyncLink } from '../../types/index.js';
import { adfToText } from '../jira/adfHelper.js';
import { classifySyncError } from '../queue/errorClassifier.js';
import { guardPendingCreationTarget } from './creationRecovery.js';
import { findExistingLinkByJiraId, issueIdLockKey } from './jiraToFresh.js';
import { buildFreshBaseline, buildJiraBaseline, startingSignatures } from './linkSnapshots.js';
import { freshNoteHash, jiraCommentHash } from './commentSync.js';
import type { IntegrationClients } from './handlerContext.js';
import { describeSameSiteHolder, writeLinkArtifacts } from './handlerSteps.js';

type Direction = 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';

/**
 * A refused manual link or unlink; `details` is sent with the error message (for example the subtask counts). A 502
 * carries the provider error as `cause`, so a caller that retries (link reconcile) can classify it; `details.busy` marks
 * a refusal because a record is being synchronized right now (worth retrying shortly).
 */
export class ManualLinkError extends Error {
  constructor(public readonly statusCode: 400 | 404 | 409 | 502, message: string, public readonly details?: Record<string, unknown>, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
  }
}

/** Options of a link made by link reconcile (JFSHD-134) or a bulk link (JFSHD-185); the manual-link route passes none. */
export interface LinkOptions {
  /** Skip only the project and issue-type checks (a proven pair whose issue moved); the sub-task check stays. */
  skipScopeCheck?: boolean;
  /** Refuse a pair with a record the rule ignores (`details.ignored`), instead of lifting that record's suppression. */
  refuseIgnored?: boolean;
  /** `ManualLinkService.basis` the caller proved the pair under; a link is refused once it differs. */
  basis?: string;
  /** Merged into the details of the LINK log entry. */
  logDetails?: Record<string, unknown>;
}

export interface ManualLinkRequest {
  jiraKey: string;
  freshTicketId: number;
  initialDirection: 'NONE' | Direction;
  pairingArtifacts: boolean;
  allowSubtaskMirroring: boolean;
}

/** A rule and the clients the records of its pairs are read through, as they were at one moment. */
export interface LinkTarget {
  rule: IntegrationRule;
  clients: IntegrationClients;
  /** `ManualLinkService.basis` at that moment. */
  basis: string;
  /** The rule's revision at that moment. */
  version: number | null;
}

/** A Jira issue with the parts `readIssue` proved present. */
type ReadIssue = JiraIssue & Required<Pick<JiraIssue, 'id' | 'fields'>>;

/** A pair that passed every check, as it was read. */
export interface InspectedPair {
  issue: ReadIssue;
  ticket: FreshTicket;
  /** Children that already mirror each other; `subtasks` and `tasks` count the ones sub-task sync will mirror. */
  mirrors: NonNullable<ManualLinkSeed['tasks']>;
  subtasks: number;
  tasks: number;
}

export interface UnlinkRequest {
  jiraKey: string;
  freshTicketId: number;
  suppressRediscovery: boolean;
}

const isNotFound = (error: unknown) => (error as any)?.response?.status === 404;

const listingFailed = (error: unknown) => new ManualLinkError(502,
  `Listing the comments, notes, attachments or tasks of the pair failed: ${classifySyncError(error).sanitizedMessage}`, undefined, error);

/** The source ids of the sub-task mirror markers of one kind in a text (see `InlineImageService.createSideEffectMarker`). */
function mirrorSources(text: string, kind: 'TASK_JIRA_TO_FRESH' | 'TASK_FRESH_TO_JIRA'): string[] {
  // A damaged marker (invalid %-sequence) is not a mirror marker; it must not fail the whole link.
  const decode = (value: string) => { try { return decodeURIComponent(value); } catch { return null; } };
  return [...text.matchAll(/\[###jira-sync-hub:effect\|([^|\]]*)\|[^|\]]*\|[^|\]]*\|([^|\]]*)\]/g)]
    .filter(match => decode(match[1]) === kind).map(match => decode(match[2]))
    .filter((source): source is string => source !== null);
}

/**
 * Pairs Jira sub-tasks with the Freshworks tasks that already mirror them: a task created from a sub-task carries a
 * TASK_JIRA_TO_FRESH marker (or the `[KEY] ` title prefix), a sub-task created from a task a TASK_FRESH_TO_JIRA
 * marker. Both sides' current state becomes the baseline, so only later edits are synchronized.
 */
function pairExistingMirrors(subtasks: JiraIssue[], freshTasks: any[]): NonNullable<ManualLinkSeed['tasks']> {
  const pairs: NonNullable<ManualLinkSeed['tasks']> = [];
  const taken = new Set<number>();
  const pair = (sub: JiraIssue, task: any, origin: 'JIRA' | 'FRESH') => {
    taken.add(Number(task.id));
    pairs.push({
      jiraSubtaskKey: sub.key, freshTaskId: Number(task.id), status: String(task.status),
      metadata: {
        origin,
        jiraSnapshot: { title: sub.fields?.summary || 'Subtask', status: sub.fields?.status?.name?.toLowerCase() || '' },
        freshSnapshot: { title: task.title, status: String(task.status) }
      }
    });
  };
  for (const sub of subtasks) {
    const fromJira = freshTasks.find(task => !taken.has(Number(task.id)) &&
      (mirrorSources(String(task.description ?? ''), 'TASK_JIRA_TO_FRESH').includes(sub.key) || String(task.title ?? '').startsWith(`[${sub.key}] `)));
    if (fromJira) { pair(sub, fromJira, 'JIRA'); continue; }
    const sources = mirrorSources(adfToText(sub.fields?.description), 'TASK_FRESH_TO_JIRA');
    const fromFresh = freshTasks.find(task => !taken.has(Number(task.id)) && sources.includes(String(task.id)));
    if (fromFresh) pair(sub, fromFresh, 'FRESH');
  }
  return pairs;
}

/** The link fields the API returns. */
function publicLink(link: SyncLink) {
  return { id: link.id, integrationId: link.integrationId, jiraIssueId: link.jiraIssueId, jiraIssueKey: link.jiraIssueKey,
    freshTicketId: link.freshTicketId, lastSyncedAt: link.lastSyncedAt };
}

/**
 * Links an existing Jira issue with an existing Freshworks ticket without creating either, and unlinks a live pair
 * (JFSHD-108). Every remote read happens before the record locks are taken; the locks cover only the database
 * transaction, the optional linking artifacts and the enqueue of the initial sync.
 */
export class ManualLinkService {
  constructor(private db: AppDatabase, private engine: Pick<SyncEngine, 'getClients' | 'withRecordLocks' | 'withLinkLock'>) {}

  /** The rule and its clients now; refuses an unknown rule and one without both connections. */
  open(integrationId: string): LinkTarget {
    const rule = this.db.getIntegration(integrationId);
    if (!rule) throw new ManualLinkError(404, 'Integration not found');
    const clients = this.engine.getClients(integrationId);
    if (!clients) throw new ManualLinkError(400, 'Jira and Freshworks connections are required');
    return { rule, clients, basis: this.basis(integrationId), version: this.db.currentRuleVersion(integrationId) };
  }

  /**
   * The rule's two connections and the sites they point at, as one comparable value. The same key or ticket id names
   * another record on another site, so a pair read or proven under one basis must not be stored under another (Project
   * Pitfalls §17). Credentials and the rule's other settings are not part of it.
   */
  basis(integrationId: string): string {
    const { jiraConnectionId, freshConnectionId } = this.db.getIntegration(integrationId) ?? {};
    const jira = jiraConnectionId ? this.db.getJiraConnectionConfig(jiraConnectionId) : null;
    const fresh = freshConnectionId ? this.db.getFreshConnectionConfig(freshConnectionId) : null;
    return crypto.createHash('sha256').update(JSON.stringify([
      jiraConnectionId, jira && connectionSiteKey('jira', jira), freshConnectionId, fresh && connectionSiteKey('fresh', fresh)])).digest('hex');
  }

  /** Reads the Jira issue a key names now; refuses one that does not exist or cannot be read. */
  async readIssue({ clients }: LinkTarget, jiraKey: string): Promise<ReadIssue> {
    let issue: JiraIssue;
    try { issue = await clients.jiraClient.getIssue(jiraKey); } catch (error) {
      // Jira answers 404 for an issue the account may not see, too.
      if (isNotFound(error)) throw new ManualLinkError(404, `Jira issue ${jiraKey} not found, or hidden from the connection's account`);
      throw new ManualLinkError(502, `Reading Jira issue ${jiraKey} failed: ${classifySyncError(error).sanitizedMessage}`, undefined, error);
    }
    if (typeof issue?.key !== 'string' || issue.id == null || !issue.fields) throw new ManualLinkError(404, `Jira issue ${jiraKey} not found`);
    return issue as ReadIssue;
  }

  /** Reads the Freshworks ticket; refuses one that does not exist, was deleted or cannot be read. */
  async readTicket({ clients }: LinkTarget, freshTicketId: number): Promise<FreshTicket> {
    let ticket: FreshTicket;
    try { ticket = await clients.freshClient.getTicket(freshTicketId); } catch (error) {
      if (isNotFound(error)) throw new ManualLinkError(404, `Freshworks ticket #${freshTicketId} not found`);
      throw new ManualLinkError(502, `Reading Freshworks ticket #${freshTicketId} failed: ${classifySyncError(error).sanitizedMessage}`, undefined, error);
    }
    if (Number(ticket?.id) !== freshTicketId || ticket.deleted === true) {
      throw new ManualLinkError(404, `Freshworks ticket #${freshTicketId} not found`);
    }
    return ticket;
  }

  /** Refuses a pair with a record the rule ignores (it was unlinked with re-creation suppressed). */
  private refuseIgnored(integrationId: string, issue: ReadIssue, freshTicketId: number): void {
    const jira = this.db.isRecordIgnored(integrationId, 'JIRA', issue.key, String(issue.id));
    if (!jira && !this.db.isRecordIgnored(integrationId, 'FRESH', String(freshTicketId))) return;
    throw new ManualLinkError(409, `${jira ? `Jira issue ${issue.key}` : `Freshworks ticket #${freshTicketId}`} is one of the ignored records of this rule`,
      { ignored: jira ? 'JIRA' : 'FRESH' });
  }

  /** Every check between the reads and the transaction, which repeats the decisive ones; refuses with the reason and writes nothing. */
  async inspect({ rule, clients }: LinkTarget, issue: ReadIssue, ticket: FreshTicket,
    options: LinkOptions & Pick<ManualLinkRequest, 'allowSubtaskMirroring'>): Promise<InspectedPair> {
    const { jiraClient, freshClient, jiraConnectionId, freshConnectionId } = clients;
    const jiraKey = issue.key;
    const jiraIssueId = String(issue.id);
    const freshTicketId = Number(ticket.id);
    if (issue.fields.issuetype?.subtask === true) throw new ManualLinkError(400, 'A Jira sub-task cannot be linked as a record of its own');

    // Before the scope: a linked issue that moved to another project is a linked issue.
    const linked = this.db.getSyncLinkByJiraKey(jiraConnectionId, jiraKey) ?? findExistingLinkByJiraId(this.db, jiraConnectionId, jiraIssueId);
    if (linked) throw new ManualLinkError(409, `Jira issue ${jiraKey} is already linked`, { existingLinkId: linked.id });
    const freshLinked = this.db.getSyncLinkByFreshId(freshConnectionId, freshTicketId);
    if (freshLinked) throw new ManualLinkError(409, `Freshworks ticket #${freshTicketId} is already linked`, { existingLinkId: freshLinked.id });

    if (!options.skipScopeCheck && issue.fields.project?.key?.toUpperCase() !== rule.jiraProjectKey.toUpperCase()) {
      throw new ManualLinkError(400, `Jira issue ${issue.key} belongs to project '${issue.fields.project?.key ?? 'unknown'}', not '${rule.jiraProjectKey}'`);
    }
    if (!options.skipScopeCheck && rule.jiraIssueType && rule.jiraIssueType.toLowerCase() !== issue.fields.issuetype?.name?.toLowerCase()) {
      throw new ManualLinkError(400, `Jira issue ${issue.key} is of type '${issue.fields.issuetype?.name ?? 'unknown'}', not '${rule.jiraIssueType}'`);
    }
    if (options.refuseIgnored) this.refuseIgnored(rule.id, issue, freshTicketId);

    // Already linked, or being created, through another connection to the same site (Project Pitfalls §18). A sibling's
    // resolved intent does not block: linking here re-homes the record and the transaction removes that intent. One
    // whose connection cannot be read does: that connection may be another site, where the intent prevents a second POST.
    for (const [provider, connectionId, recordId, issueId] of [['JIRA', jiraConnectionId, jiraKey, jiraIssueId], ['FRESH', freshConnectionId, String(freshTicketId), undefined]] as const) {
      const held = this.db.findSameSiteHolder(provider, connectionId, recordId, issueId);
      if (held && (!held.intent?.result || held.siteUnknown)) throw new ManualLinkError(409, describeSameSiteHolder(provider, recordId, held), {
        integrationId: held.integrationId, ...(held.linkId ? { existingLinkId: held.linkId } : { intent: { direction: held.intent!.direction, sourceId: held.intent!.sourceId } }) });
    }
    for (const [intentDirection, sourceId, connectionId] of [['JIRA_TO_FRESH', jiraKey, jiraConnectionId], ['FRESH_TO_JIRA', String(freshTicketId), freshConnectionId]] as const) {
      const intent = this.db.getCreationIntent(intentDirection, sourceId, connectionId);
      if (intent && intent.remoteResult === undefined && !intent.rejected) {
        throw new ManualLinkError(409, `A creation from ${intentDirection === 'JIRA_TO_FRESH' ? `Jira ${jiraKey}` : `Freshworks #${freshTicketId}`} has an unknown outcome; resolve its creation intent first`,
          { intent: { direction: intentDirection, sourceId } });
      }
    }
    // A resolved creation of this very pair (through this connection or a same-site one) that was never linked left its
    // marker in the created record; linking the pair is its recovery, and the transaction removes that intent.
    const pairMarkers = (intentDirection: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA', sourceId: string, connectionId: string, isPairTarget: (result: any) => boolean) =>
      [connectionId, ...this.db.sameSiteConnectionIds(connectionId)].map(id => this.db.getCreationIntent(intentDirection, sourceId, id))
        .filter(intent => intent && !intent.rejected && intent.remoteResult !== undefined && isPairTarget(intent.remoteResult))
        .map(intent => intent!.marker);
    try {
      guardPendingCreationTarget(this.db, 'JIRA_TO_FRESH', adfToText(issue.fields.description),
        pairMarkers('FRESH_TO_JIRA', String(freshTicketId), freshConnectionId, result => result?.key === jiraKey || String(result?.id) === jiraIssueId));
      guardPendingCreationTarget(this.db, 'FRESH_TO_JIRA', String(ticket.description ?? ticket.description_text ?? ''),
        pairMarkers('JIRA_TO_FRESH', jiraKey, jiraConnectionId, result => Number(result?.id) === freshTicketId));
    } catch (error) {
      throw new ManualLinkError(409, (error as Error).message);
    }

    // A side is mirrored only when both the sub-task direction and the rule direction run it: a one-way rule never
    // runs the other handler, so its children are never mirrored and must not be counted.
    // Freshdesk tickets have no tasks; a rule that is off may still have the option there (it cannot be enabled with it).
    const subtaskDirection = rule.subtaskSync?.enabled && this.db.getFreshConnectionConfig(freshConnectionId)?.platform !== 'freshdesk'
      ? (rule.subtaskSync.direction ?? 'BIDIRECTIONAL') : undefined;
    const mirrorsJiraSubtasks = Boolean(subtaskDirection) && subtaskDirection !== 'FRESH_TO_JIRA' && rule.direction !== 'FRESH_TO_JIRA';
    const mirrorsFreshTasks = Boolean(subtaskDirection) && subtaskDirection !== 'JIRA_TO_FRESH' && rule.direction !== 'JIRA_TO_FRESH';
    const subtaskSync = mirrorsJiraSubtasks || mirrorsFreshTasks;
    let mirrors: NonNullable<ManualLinkSeed['tasks']> = [];
    let subtasks = 0;
    let tasks = 0;
    try {
      const freshTasks = subtaskSync ? await freshClient.getTasks(freshTicketId) : [];
      // Children that already mirror each other (the pair was linked before) are paired again, not copied.
      const unmirrored = (subtaskSync ? issue.fields.subtasks ?? [] : [])
        .filter((sub: any) => !this.db.getSyncedTaskByJiraKey(sub.key, jiraConnectionId));
      if (freshTasks.length && unmirrored.length) {
        mirrors = pairExistingMirrors(await Promise.all(unmirrored.map((sub: any) => jiraClient.getIssue(sub.key))), freshTasks);
      }
      if (mirrorsJiraSubtasks) {
        subtasks = unmirrored.filter((sub: any) => !mirrors.some(pair => pair.jiraSubtaskKey === sub.key)).length;
      }
      if (mirrorsFreshTasks) {
        tasks = freshTasks.filter((task: any) => !mirrors.some(pair => pair.freshTaskId === Number(task.id))).length;
      }
    } catch (error) {
      throw listingFailed(error);
    }
    if ((subtasks || tasks) && !options.allowSubtaskMirroring) {
      throw new ManualLinkError(409, 'Sub-task sync would mirror the existing sub-tasks and tasks of this pair; confirm to continue', { subtasks, tasks });
    }
    return { issue, ticket, mirrors, subtasks, tasks };
  }

  /**
   * Validate both records, record their current state as the link's baselines and store the pair. Returns the link, the
   * seeded counts and the `subtasks` and `tasks` that sub-task sync will mirror.
   */
  async link(integrationId: string, request: ManualLinkRequest, actor?: string, options: LinkOptions = {}) {
    const target = this.open(integrationId);
    const { rule } = target;
    if (options.basis !== undefined && options.basis !== target.basis) {
      throw new ManualLinkError(409, 'The connections of the rule changed since this pair was found');
    }
    const direction = request.initialDirection === 'NONE' ? undefined : request.initialDirection;
    if (direction && !rule.enabled) throw new ManualLinkError(400, 'An initial sync needs an enabled integration rule');
    if (direction && rule.direction !== 'BIDIRECTIONAL' && rule.direction !== direction) {
      throw new ManualLinkError(400, `The integration rule does not sync ${direction}`);
    }
    const issue = await this.readIssue(target, request.jiraKey);
    const ticket = await this.readTicket(target, request.freshTicketId);
    const pair = await this.inspect(target, issue, ticket, { ...options, allowSubtaskMirroring: request.allowSubtaskMirroring });
    return this.store(target, pair, request, actor, options);
  }

  /** Records the current state of an inspected pair as the link's baselines and stores it; then the optional artifacts and initial sync. */
  async store(target: LinkTarget, { issue, ticket, mirrors, subtasks, tasks }: InspectedPair,
    request: Pick<ManualLinkRequest, 'initialDirection' | 'pairingArtifacts'>, actor?: string, options: LinkOptions = {}) {
    const { rule, clients: { jiraClient, freshClient, jiraConnectionId, freshConnectionId } } = target;
    const integrationId = rule.id;
    const jiraKey = issue.key;
    const jiraIssueId = String(issue.id);
    const freshTicketId = Number(ticket.id);

    // Inventory: everything that exists now is recorded as seen, so the first sync does not copy it.
    let seed: ManualLinkSeed;
    try {
      const [comments, conversations] = await Promise.all([jiraClient.getComments(jiraKey), freshClient.getConversations(freshTicketId)]);
      const freshAttachments = [...(ticket.attachments ?? []), ...conversations.flatMap(conv => (conv.attachments ?? []) as FreshAttachment[])];
      seed = {
        jiraComments: comments.map(comment => ({ id: String(comment.id), hash: jiraCommentHash(comment) })),
        freshNotes: conversations.map(conv => ({ id: Number(conv.id), hash: freshNoteHash(conv) })),
        jiraAttachments: (issue.fields.attachment ?? []).map((att: any) => ({ id: String(att.id), fileName: String(att.filename ?? ''), fileSize: Number(att.size ?? 0) })),
        freshAttachments: freshAttachments.map(att => ({ id: Number(att.id), fileName: String(att.name ?? att.file_name ?? ''), fileSize: Number(att.size ?? 0) })),
        tasks: mirrors
      };
    } catch (error) {
      throw listingFailed(error);
    }

    const jiraBaseline = buildJiraBaseline(issue, rule);
    const freshBaseline = buildFreshBaseline(ticket, rule);
    const link: SyncLink = {
      id: crypto.randomUUID(), integrationId, jiraIssueId, jiraIssueKey: jiraKey, freshTicketId,
      jiraChecksum: jiraBaseline.checksum, freshChecksum: freshBaseline.checksum, lastSyncedAt: new Date().toISOString(),
      metadata: {
        jiraSnapshot: jiraBaseline.snapshot,
        freshSnapshot: freshBaseline.snapshot,
        jiraMappingSignatures: startingSignatures(rule, 'JIRA_TO_FRESH', issue),
        freshMappingSignatures: startingSignatures(rule, 'FRESH_TO_JIRA', ticket)
      }
    };
    const jiraConfig = this.db.getJiraConnectionConfig(jiraConnectionId);
    const jiraBaseUrl = jiraConfig?.baseUrl ?? '';

    const locked = await this.engine.withRecordLocks([`jira:${jiraConnectionId}:${jiraKey}`, issueIdLockKey(jiraConfig, jiraConnectionId, jiraIssueId),
      `fresh:${freshConnectionId}:${freshTicketId}`, `link:${link.id}`], async () => {
        // No await from here to the insert: the pair is stored for the rule and the sites it was read for, or not at all.
        if (this.basis(integrationId) !== target.basis || this.db.currentRuleVersion(integrationId) !== target.version) {
          throw new ManualLinkError(409, 'The rule or one of its connections changed while the records were read; try again', { busy: true });
        }
        if (options.refuseIgnored) this.refuseIgnored(integrationId, issue, freshTicketId);
        const stored = this.db.insertManualSyncLink(link, seed, {
          actor, details: { initialDirection: request.initialDirection, pairingArtifacts: request.pairingArtifacts, subtasks, tasks, ...options.logDetails }
        });
        if (stored.status !== 'created') return stored;
        const warnings = request.pairingArtifacts
          ? (await writeLinkArtifacts(this.db, jiraClient, freshClient, {
            integration: rule, linkId: link.id, jiraKey, freshTicketId, jiraBaseUrl, remoteLinkStatus: ticket.status,
            ticketIdToJira: true, issueKeyToFresh: true, jiraLinkToFresh: true, pairing: true,
            baselineLink: stored.link, current: { issue, ticket }
          })).warnings
          : [];
        const job = request.initialDirection === 'NONE' ? undefined : this.db.enqueueLinkSync(integrationId, stored.link, request.initialDirection);
        return { ...stored, warnings, jobId: job?.jobId };
      });
    if (!locked.acquired) throw new ManualLinkError(409, 'One of the records is being synchronized; retry shortly', { busy: true });
    const result = locked.value!;
    switch (result.status) {
      case 'created':
        return { link: publicLink(this.db.getSyncLinkById(integrationId, link.id) ?? result.link), seeded: result.seeded,
          artifacts: request.pairingArtifacts, jobId: result.jobId, warnings: result.warnings, subtasks, tasks };
      case 'jiraLinked': throw new ManualLinkError(409, `Jira issue ${jiraKey} is already linked`, { existingLinkId: result.existingLinkId });
      case 'freshLinked': throw new ManualLinkError(409, `Freshworks ticket #${freshTicketId} is already linked`, { existingLinkId: result.existingLinkId });
      case 'processing': throw new ManualLinkError(409, 'A sync job of one of the records is being processed; retry shortly', { busy: true });
      case 'intentPending': throw new ManualLinkError(409, result.siteUnknown
        ? `A creation from ${result.direction} ${result.sourceId} has a counterpart that was never linked, and a connection it used cannot be read; ` +
          'make that connection readable again first (start the service with the SETTINGS_ENCRYPTION_KEY it was saved with, replace its configuration on the Connections tab, or restore the database from a backup)'
        : result.resolved
        ? `A resolved creation intent of ${result.direction} ${result.sourceId} names one of these records as its result; resolve or reject it first`
        : `A creation from ${result.direction} ${result.sourceId} has an unknown outcome; resolve its creation intent first`,
      { intent: { direction: result.direction, sourceId: result.sourceId } });
      default: throw new ManualLinkError(404, 'Integration not found');
    }
  }

  /**
   * Unlink a live pair: no remote call, both records stay as they are. The identifiers in the request must still
   * match the stored link, so a stale dashboard row cannot unlink a pair that changed since it was loaded.
   */
  async unlink(integrationId: string, linkId: string, request: UnlinkRequest, actor?: string) {
    if (!this.db.getIntegration(integrationId)) throw new ManualLinkError(404, 'Integration not found');
    const link = this.db.getSyncLinkById(integrationId, linkId);
    if (!link) throw new ManualLinkError(404, 'Sync link not found');
    if (link.jiraIssueKey !== request.jiraKey || link.freshTicketId !== request.freshTicketId) {
      throw new ManualLinkError(409, 'Link changed; reload');
    }
    const locked = await this.engine.withLinkLock(link.id, async () => this.db.unlinkSyncLink(integrationId, link.id, request.jiraKey,
      request.freshTicketId, { suppressRediscovery: request.suppressRediscovery, reason: 'unlinked by an operator', actor }));
    if (!locked.acquired || locked.value?.status === 'processing') throw new ManualLinkError(409, 'Sync link is being processed; retry shortly');
    if (locked.value?.status !== 'removed') throw new ManualLinkError(409, 'Link changed; reload');
    const { status: _status, ...counts } = locked.value;
    return { removed: true, suppressRediscovery: request.suppressRediscovery, ...counts };
  }
}
