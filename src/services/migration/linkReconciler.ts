import crypto from 'node:crypto';
import type { AppDatabase, SameSiteHolder } from '../../db/database.js';
import type { IntegrationClients } from '../sync/handlerContext.js';
import { ManualLinkError, type ManualLinkService } from '../sync/manualLinkService.js';
import { findExistingLinkByJiraId } from '../sync/jiraToFresh.js';
import { describeSameSiteHolder } from '../sync/handlerSteps.js';
import { matchesFreshNewItem } from '../sync/freshRouting.js';
import { classifySyncError } from '../queue/errorClassifier.js';
import { freshIssueKeyClaim, freshPairingTokens, jiraPairingTokens, jiraTicketIdClaim, type PairingTokens } from '../sync/pairingEvidence.js';
import type { FreshTicket, IntegrationRule, JiraIssue, MigrationItemDiagnostic, MigrationTask } from '../../types/index.js';

/** Page size of the Jira listing (as polling). */
const JIRA_PAGE_SIZE = 50;
/** Page cap of the Jira listing (as polling). */
const MAX_JIRA_PAGES = 10_000;
/** Freshworks lists 30 tickets per page; Freshdesk stops at page 300. */
const FRESH_PAGE_SIZE = 30;
const MAX_FRESHDESK_PAGES = 300;
const MAX_FRESH_PAGES = 10_000;

/** What the reconcile of one rule needs from the migration engine that hosts its task (JFSHD-134). */
export interface LinkReconcileContext {
  db: AppDatabase;
  rule: IntegrationRule;
  clients: IntegrationClients;
  /** The RUNNING task row; `query` is the window start (ISO). */
  task: MigrationTask;
  manualLinks: Pick<ManualLinkService, 'basis' | 'link'>;
  /** Runs one provider call with the task's transient retry: it waits for the site's rate-limit pause, not the maintenance pause. */
  retry<T>(connectionIds: string[], run: () => Promise<T>): Promise<T>;
  /** False once the task was cancelled or the engine stops. */
  isRunning(): boolean;
  actor?: string;
  now: () => number;
}

type Outcome = 'LINKED' | 'NO_EVIDENCE' | 'IGNORED' | 'CONFLICT' | 'ATTENTION' | 'ERROR';

/** One record's claims: this rule's pairing tokens (removed links dropped) and its cross-reference field. */
interface Evidence<P> {
  tokens: Array<{ linkId: string; partner: P }>;
  field: P | null;
  unparsed: boolean;
  /** Ids of the other rules whose (not removed) pairing tokens the record carries. */
  otherRules: string[];
  /** Records named by the tokens of links removed before the snapshot. */
  removed: P[];
}

interface JiraRecord { id: string; key: string; fields: Record<string, any>; evidence: Evidence<number> }
interface FreshRecord { id: number; ticket: FreshTicket; evidence: Evidence<string> }
/**
 * A pair's proof. `decided` (not proven): the partner claims the candidate, so its own decision would check this same
 * pair again; it is not examined a second time.
 */
type Proof = { proven: true; evidence: 'pairingToken' | 'crossReferenceFields' } | { proven: false; reason?: string; decided?: boolean };
interface ProvenPair { jira: JiraRecord; fresh: FreshRecord; evidence: 'pairingToken' | 'crossReferenceFields' }

/** A listing that could not be read to its end: the task ends FAILED with this (fixed) message. */
class ReconcileIncompleteError extends Error {}
/** The task was cancelled between two candidates. */
class ReconcileStoppedError extends Error {}

const isNotFound = (error: unknown) => (error as { response?: { status?: number } } | null)?.response?.status === 404;
const pairLabel = (jiraKey: string, freshId: number) => `Jira ${jiraKey} and Freshworks #${freshId}`;
/** A same-site holder's link: true (skipped), or the holder when its connection cannot be read; false without a link. */
const sameSiteLink = (held: SameSiteHolder | null): boolean | SameSiteHolder => held?.linkId ? held.siteUnknown ? held : true : false;

/**
 * Link reconcile after a restore (JFSHD-134): rebuilds the links of one disabled rule from evidence left on both remote
 * records, without any remote write. A pair is linked only when both records prove it: the same pairing token of this
 * rule in a bot-authored comment and note, or the two cross-reference fields naming each other. It is linked like a
 * manual link without artifacts, so everything on both records is recorded as seen and nothing is copied. Every
 * other outcome is reported per record in the Activity log.
 *
 * Window: records updated since the task's window start. Every pairing artifact is written to both records after the
 * pair was made, so a pair lost in the restore was updated after the snapshot on both sides.
 */
export class LinkReconciler {
  private readonly db: AppDatabase;
  private readonly rule: IntegrationRule;
  private readonly clients: IntegrationClients;
  /** The sites every pair is proven on: `clients` keep reading them when a connection is pointed elsewhere during the run. */
  private readonly basis: string;
  private readonly windowStart: string;
  private readonly windowStartMs: number;
  private readonly jiraBotId: string | undefined;
  private readonly freshBotId: number | undefined;
  private readonly removedLinkIds: Set<string>;
  private readonly unlinked: Set<string>;
  /** Names of every rule in the database (readable or not), for the other-rule token message. */
  private readonly ruleNames = new Map<string, string>();
  /** Other rules (any state) on the same Jira and Freshworks sites: they could own a pair proven by fields alone. */
  private readonly overlapping: IntegrationRule[];
  private readonly jiraHasSiblings: boolean;
  private readonly freshHasSiblings: boolean;
  /** `J:<issueId>` and `F:<ticketId>` of the records already decided. */
  private readonly handled = new Set<string>();
  private readonly jiraKeys = new Map<string, { id: string; key: string } | null>();
  private readonly freshGoneIds = new Map<number, boolean>();

  private total = 0;
  private processed = 0;
  private linked = 0;
  private review = 0;
  private noEvidence = 0;
  private readonly errors: string[] = [];
  private readonly diagnostics: MigrationItemDiagnostic[] = [];

  constructor(private readonly ctx: LinkReconcileContext) {
    const { db, rule, clients, task } = ctx;
    this.db = db;
    this.rule = rule;
    this.clients = clients;
    this.basis = ctx.manualLinks.basis(rule.id);
    this.windowStart = task.query!;
    this.windowStartMs = Date.parse(this.windowStart);
    this.jiraBotId = db.getJiraConnectionConfig(clients.jiraConnectionId)?.serviceAccountId?.trim() || undefined;
    const agent = Number(db.getFreshConnectionConfig(clients.freshConnectionId)?.serviceAgentId);
    this.freshBotId = Number.isSafeInteger(agent) && agent > 0 ? agent : undefined;
    this.removedLinkIds = db.auditedRemovedLinkIds();
    this.unlinked = db.unlinkedPairs(rule.id);
    const { rules, invalid } = db.listIntegrations();
    for (const other of [...rules, ...invalid]) this.ruleNames.set(other.id, other.name);
    const jiraSiblings = db.sameSiteConnectionIds(clients.jiraConnectionId);
    const freshSiblings = db.sameSiteConnectionIds(clients.freshConnectionId);
    this.jiraHasSiblings = jiraSiblings.length > 0;
    this.freshHasSiblings = freshSiblings.length > 0;
    const jiraSite = new Set([clients.jiraConnectionId, ...jiraSiblings]);
    const freshSite = new Set([clients.freshConnectionId, ...freshSiblings]);
    this.overlapping = rules.filter(other => other.id !== rule.id && Boolean(other.jiraConnectionId && jiraSite.has(other.jiraConnectionId)) &&
      Boolean(other.freshConnectionId && freshSite.has(other.freshConnectionId)));
  }

  /**
   * Runs both passes and records the result on the task: COMPLETED, FAILED when a listing could not be read to its end
   * (the links made so far stay), CANCELLED when the task was cancelled. Throws only on an unexpected error.
   */
  async run(): Promise<void> {
    this.log('SUCCESS', `Link reconcile started for rule "${this.rule.name}" from ${this.windowStart}`);
    if (!this.jiraBotId) this.errors.push('Jira bot account id unknown: pairing comments cannot be checked; verify the connection');
    if (!this.freshBotId) this.errors.push('Freshworks bot agent id unknown: pairing notes cannot be checked; verify the connection');
    // Stored now, so an unexpected failure before the first outcome keeps them (the engine appends its reason).
    if (this.errors.length) this.save();
    let incomplete: string | undefined;
    try {
      await this.jiraPass();
      if (this.rule.direction !== 'JIRA_TO_FRESH') await this.freshPass();
    } catch (error) {
      if (error instanceof ReconcileIncompleteError && this.ctx.isRunning()) incomplete = error.message;
      else if (this.ctx.isRunning()) throw error;
    }
    const status = !this.ctx.isRunning() ? 'CANCELLED' : incomplete ? 'FAILED' : 'COMPLETED';
    if (incomplete) this.errors.push(incomplete);
    this.save(status);
    const counts = `${this.linked} linked, ${this.review} need review, ${this.noEvidence} without evidence`;
    if (status === 'COMPLETED') this.log('SUCCESS', `Link reconcile finished: ${counts}`);
    else if (status === 'CANCELLED') this.log('SKIPPED', `Link reconcile cancelled: ${counts}`);
    else this.log('FAILED', `Link reconcile stopped: ${incomplete}; ${counts}`, incomplete);
  }

  // --- Listings ---

  /**
   * Every issue of the rule's project and issue type updated in the window, by key. Each request is a new search from the
   * fixed window start (`-<N>m`, N recomputed right before it) after the last key seen; no page token is ever sent.
   */
  private async jiraPass(): Promise<void> {
    const { jiraClient, jiraConnectionId } = this.clients;
    const quote = (value: string) => JSON.stringify(value);
    const ticketField = this.rule.jiraCustomFieldForTicketId?.trim();
    const fields = ['updated', 'project', 'issuetype', ...(ticketField ? [ticketField] : [])];
    const incomplete = (cause: string) => new ReconcileIncompleteError(`Jira listing incomplete (${cause}); the links made so far are kept; run reconcile again`);
    const seen = new Set<string>();
    let lastKey: string | undefined;
    for (let page = 0; ; page++) {
      this.checkRunning();
      if (page >= MAX_JIRA_PAGES) throw incomplete('the page limit was reached');
      const minutes = Math.max(1, Math.ceil((this.ctx.now() - this.windowStartMs) / 60_000) + 1);
      const jql = `project = ${quote(this.rule.jiraProjectKey)} AND issuetype = ${quote(this.rule.jiraIssueType)} AND updated >= "-${minutes}m"` +
        `${lastKey ? ` AND key > ${quote(lastKey)}` : ''} ORDER BY key ASC`;
      let batch: Awaited<ReturnType<typeof jiraClient.searchIssues>>;
      try {
        batch = await this.ctx.retry([jiraConnectionId], () => jiraClient.searchIssues(jql, 0, JIRA_PAGE_SIZE, fields, undefined, false));
      } catch (error) {
        this.stopIfCancelled(error);
        this.errors.push(`Jira listing failed: ${classifySyncError(error).sanitizedMessage}`);
        throw incomplete('the search failed');
      }
      const issues = Array.isArray(batch?.issues) ? batch.issues : null;
      if (!issues) throw incomplete('the search returned no issue list');
      for (const issue of issues) {
        if (typeof issue?.key !== 'string' || !issue.key || issue.id == null) throw incomplete('an issue had no key');
        if (seen.has(issue.key)) throw incomplete('a key was returned twice');
        seen.add(issue.key);
      }
      for (const issue of issues) {
        this.checkRunning();
        await this.examineJira(issue);
      }
      if (!issues.length) {
        if (batch.isLast === false) throw incomplete('an empty page was not the last');
        break;
      }
      // A short page is not the end while Jira reports more (the search may return fewer than maxResults per page);
      // searchIssues always sets isLast, the offset fallback from the total.
      if (batch.isLast !== false) break;
      lastKey = issues[issues.length - 1].key;
    }
  }

  /**
   * The Freshworks tickets discovery would queue once the rule is enabled: updated in the window (the polling listing),
   * unlinked, in the rule's new-item scope and not ignored.
   */
  private async freshPass(): Promise<void> {
    const { freshClient, freshConnectionId } = this.clients;
    const isFreshdesk = this.db.getFreshConnectionConfig(freshConnectionId)?.platform === 'freshdesk';
    const cap = isFreshdesk ? MAX_FRESHDESK_PAGES : MAX_FRESH_PAGES;
    // Without `orderBy` only the Freshdesk listing is ordered by updated_at: on Freshservice an unread page
    // can hold an earlier update, so a rerun starts from the window start again.
    let reached: string | undefined;
    const incomplete = () => {
      const at = reached ?? this.windowStart;
      return new ReconcileIncompleteError(`Freshworks listing incomplete at ${at}; the links made so far are kept; run reconcile again with since=${at}`);
    };
    for (let page = 1; ; page++) {
      this.checkRunning();
      if (page > cap) throw incomplete();
      let tickets: FreshTicket[];
      try {
        tickets = await this.ctx.retry([freshConnectionId], () => freshClient.getUpdatedTickets(this.windowStart, page, { workspaceId: this.rule.freshWorkspaceId }));
      } catch (error) {
        this.stopIfCancelled(error);
        this.errors.push(`Freshworks listing failed: ${classifySyncError(error).sanitizedMessage}`);
        throw incomplete();
      }
      if (tickets.some(ticket => !Number.isSafeInteger(Number(ticket?.id)) || Number(ticket.id) <= 0)) throw incomplete();
      for (const ticket of tickets) {
        this.checkRunning();
        await this.examineFresh(ticket);
      }
      const last = Date.parse(String(tickets[tickets.length - 1]?.updated_at ?? ''));
      if (isFreshdesk && Number.isFinite(last)) reached = new Date(last).toISOString();
      if (tickets.length < FRESH_PAGE_SIZE) break;
    }
  }

  // --- Candidates ---

  private async examineJira(issue: JiraIssue): Promise<void> {
    const id = String(issue.id);
    if (this.handled.has(`J:${id}`) || issue.fields?.issuetype?.subtask === true) return;
    const linked = this.jiraLinked(issue.key, id);
    if (linked === true) return;
    this.total++;
    if (linked) {
      this.handled.add(`J:${id}`);
      return this.outcome('CONFLICT', { jiraKey: issue.key }, describeSameSiteHolder('JIRA', issue.key, linked));
    }
    try {
      const comments = await this.read(this.clients.jiraConnectionId, () => this.clients.jiraClient.getComments(issue.key));
      await this.decideJira({ id, key: issue.key, fields: issue.fields ?? {}, evidence: this.jiraEvidence(issue.fields, comments) });
    } catch (error) {
      this.stopIfCancelled(error);
      this.outcome('ERROR', { jiraKey: issue.key }, `Jira ${issue.key} could not be checked: ${classifySyncError(error).sanitizedMessage}`);
    }
  }

  private async examineFresh(listed: FreshTicket): Promise<void> {
    const id = Number(listed.id);
    if (this.handled.has(`F:${id}`)) return;
    const linked = this.freshLinked(id);
    if (linked === true || !matchesFreshNewItem(this.rule, listed) || this.db.isRecordIgnored(this.rule.id, 'FRESH', String(id))) return;
    this.total++;
    if (linked) {
      this.handled.add(`F:${id}`);
      return this.outcome('CONFLICT', { freshId: id }, describeSameSiteHolder('FRESH', String(id), linked));
    }
    try {
      const record = await this.loadFresh(id);
      if (!record) { this.processed++; this.save(); return; } // deleted since it was listed
      await this.decideFresh(record);
    } catch (error) {
      this.stopIfCancelled(error);
      this.outcome('ERROR', { freshId: id }, `Freshworks #${id} could not be checked: ${classifySyncError(error).sanitizedMessage}`);
    }
  }

  private async decideJira(x: JiraRecord): Promise<void> {
    this.handled.add(`J:${x.id}`);
    const conflict = this.ownConflict(x.evidence);
    if (conflict) return this.outcome('CONFLICT', { jiraKey: x.key }, `Jira ${x.key} ${conflict}`);
    const claimed = [...new Set([...x.evidence.tokens.map(token => token.partner), ...(x.evidence.field !== null ? [x.evidence.field] : [])])];
    if (!claimed.length) return this.reportNoEvidence({ jiraKey: x.key }, this.jiraSilent(x), 'has no pairing evidence');
    const partners: FreshRecord[] = [];
    for (const freshId of claimed) {
      const partner = await this.loadFresh(freshId);
      if (partner) partners.push(partner);
    }
    if (!partners.length) return this.reportNoEvidence({ jiraKey: x.key }, this.jiraSilent(x), 'names only Freshworks tickets that no longer exist');
    if (partners.length > 1) {
      // The counterparts that name the candidate back are covered by this entry (one with a conflict of its own is reported on its own).
      for (const partner of partners) if (!this.ownConflict(partner.evidence) && await this.freshClaimsJira(partner, x)) this.handled.add(`F:${partner.id}`);
      return this.outcome('CONFLICT', { jiraKey: x.key }, `Jira ${x.key} names several counterparts (${partners.map(partner => `Freshworks #${partner.id}`).join(', ')})`);
    }
    const [partner] = partners;
    const proof = await this.prove(x, partner, 'JIRA');
    if (proof.proven) return this.linkPair({ jira: x, fresh: partner, evidence: proof.evidence });
    // A decided partner is covered by this entry: it is not examined again.
    if (proof.decided) this.handled.add(`F:${partner.id}`);
    return this.outcome('CONFLICT', { jiraKey: x.key },
      `Jira ${x.key} ${proof.reason ?? `has one-sided evidence (names ${claimed.map(id => `Freshworks #${id}`).join(', ')})`}`);
  }

  private async decideFresh(x: FreshRecord): Promise<void> {
    this.handled.add(`F:${x.id}`);
    const conflict = this.ownConflict(x.evidence);
    if (conflict) return this.outcome('CONFLICT', { freshId: x.id }, `Freshworks #${x.id} ${conflict}`);
    const claimed = [...new Set([...x.evidence.tokens.map(token => token.partner), ...(x.evidence.field !== null ? [x.evidence.field] : [])])];
    if (!claimed.length) return this.reportNoEvidence({ freshId: x.id }, false, 'has no pairing evidence');
    // By issue id: an old and a new key of one moved issue are one counterpart.
    const partners = new Map<string, JiraRecord>();
    for (const key of claimed) {
      const partner = await this.loadJira(key);
      if (partner && !partners.has(partner.id)) partners.set(partner.id, partner);
    }
    if (!partners.size) return this.reportNoEvidence({ freshId: x.id }, false, 'names only Jira issues that no longer exist');
    if (partners.size > 1) {
      for (const partner of partners.values()) if (!this.ownConflict(partner.evidence) && this.jiraClaimsFresh(partner, x.id)) this.handled.add(`J:${partner.id}`);
      return this.outcome('CONFLICT', { freshId: x.id }, `Freshworks #${x.id} names several counterparts (${[...partners.values()].map(partner => `Jira ${partner.key}`).join(', ')})`);
    }
    const [partner] = partners.values();
    const proof = await this.prove(partner, x, 'FRESH');
    if (proof.proven) return this.linkPair({ jira: partner, fresh: x, evidence: proof.evidence });
    if (proof.decided) this.handled.add(`J:${partner.id}`);
    return this.outcome('CONFLICT', { freshId: x.id },
      `Freshworks #${x.id} ${proof.reason ?? `has one-sided evidence (names ${claimed.map(key => `Jira ${key}`).join(', ')})`}`);
  }

  // --- Proof ---

  /** A record's own conflict: a pairing text that does not match the template, or another rule's pairing token. */
  private ownConflict(evidence: Evidence<unknown>): string | null {
    if (evidence.unparsed) return 'has a pairing comment that is not recognised';
    const other = evidence.otherRules[0];
    if (other === undefined) return null;
    const name = this.ruleNames.get(other);
    return name !== undefined
      ? `carries the pairing marker of rule "${name}" (${other}); reconcile that rule`
      : `carries the pairing marker of rule ${other}, which is not in this database; recreate the rule with this id (POST /api/integrations with id and enabled:false) and reconcile it`;
  }

  /**
   * Whether `jira` and `fresh` prove each other. The candidate names only this partner (a record that names more than one
   * that exists is a conflict before any proof), and the partner (the side that is not the candidate) must claim only the
   * candidate; claims of records that no longer exist are dropped. A pairing token proves the pair; two cross-reference
   * fields do unless the pair was unlinked before the snapshot or another rule could own it.
   */
  private async prove(jira: JiraRecord, fresh: FreshRecord, candidate: 'JIRA' | 'FRESH'): Promise<Proof> {
    const partner = candidate === 'JIRA' ? `Freshworks #${fresh.id}` : `Jira ${jira.key}`;
    const partnerEvidence = candidate === 'JIRA' ? fresh.evidence : jira.evidence;
    if (partnerEvidence.unparsed) return { proven: false, reason: `names ${partner}, whose pairing comment is not recognised` };
    if (partnerEvidence.otherRules.length) return { proven: false, reason: `names ${partner}, which ${this.ownConflict(partnerEvidence)}` };

    const freshKeys = [...fresh.evidence.tokens.map(token => token.partner), ...(fresh.evidence.field !== null ? [fresh.evidence.field] : [])];
    const namesJira = new Map<string, 'yes' | 'no' | 'gone'>();
    for (const key of new Set(freshKeys)) namesJira.set(key, await this.namesJira(key, jira));
    let partnerClaims: boolean;
    if (candidate === 'JIRA') {
      const values = [...namesJira.values()];
      // Decided when it also claims the candidate, so the Freshworks pass does not decide this pair a second time.
      if (values.includes('no')) return { proven: false, decided: values.includes('yes'), reason: `names ${partner}, which also names another Jira issue` };
      partnerClaims = values.includes('yes');
    } else {
      const jiraIds = [...jira.evidence.tokens.map(token => token.partner), ...(jira.evidence.field !== null ? [jira.evidence.field] : [])];
      partnerClaims = jiraIds.includes(fresh.id);
      for (const id of new Set(jiraIds)) {
        if (id !== fresh.id && !await this.freshGone(id)) return { proven: false, decided: partnerClaims, reason: `names ${partner}, which also names another Freshworks ticket` };
      }
    }

    const tokenProof = jira.evidence.tokens.some(token => token.partner === fresh.id &&
      fresh.evidence.tokens.some(other => other.linkId === token.linkId && namesJira.get(other.partner) === 'yes'));
    if (tokenProof) return { proven: true, evidence: 'pairingToken' };
    const fieldProof = jira.evidence.field === fresh.id && fresh.evidence.field !== null && namesJira.get(fresh.evidence.field) === 'yes';
    if (!fieldProof) return { proven: false, decided: partnerClaims };
    // An unlink recorded under any key that names this issue, also an old key of a moved one.
    let unlinked = jira.evidence.removed.includes(fresh.id);
    const unlinkedKeys = [...fresh.evidence.removed, ...[...this.unlinked].filter(pair => pair.endsWith(`|${fresh.id}`)).map(pair => pair.slice(0, pair.lastIndexOf('|')))];
    for (const key of new Set(unlinkedKeys)) if (!unlinked) unlinked = await this.namesJira(key, jira) === 'yes';
    if (unlinked) return { proven: false, decided: true, reason: `and ${partner} were unlinked before the snapshot; link manually if still wanted` };
    if (this.coveredByAnotherRule(jira)) {
      return { proven: false, decided: true,
        reason: `and ${partner} name each other only in their fields, and another rule covers these records; link the pair manually under the right rule` };
    }
    return { proven: true, evidence: 'crossReferenceFields' };
  }

  /** Whether a Jira key names this issue: the same key (case-insensitive) or, for a moved issue, the same issue id. */
  private async namesJira(key: string, jira: JiraRecord): Promise<'yes' | 'no' | 'gone'> {
    if (key.toUpperCase() === jira.key.toUpperCase()) return 'yes';
    const resolved = await this.resolveJiraKey(key);
    return !resolved ? 'gone' : resolved.id === jira.id ? 'yes' : 'no';
  }

  /** Whether a ticket's pairing tokens or field name this Jira issue (a moved issue also by an old key). */
  private async freshClaimsJira(fresh: FreshRecord, jira: JiraRecord): Promise<boolean> {
    for (const key of new Set([...fresh.evidence.tokens.map(token => token.partner), ...(fresh.evidence.field !== null ? [fresh.evidence.field] : [])])) {
      if (await this.namesJira(key, jira) === 'yes') return true;
    }
    return false;
  }

  /** Whether an issue's pairing tokens or field name this Freshworks ticket. */
  private jiraClaimsFresh(jira: JiraRecord, freshId: number): boolean {
    return jira.evidence.tokens.some(token => token.partner === freshId) || jira.evidence.field === freshId;
  }

  /** Another rule (any state) on the same sites, project and a compatible issue type could own the pair. */
  private coveredByAnotherRule(jira: JiraRecord): boolean {
    const projects = [this.rule.jiraProjectKey, jira.fields?.project?.key].filter((key): key is string => typeof key === 'string' && Boolean(key))
      .map(key => key.toUpperCase());
    const types = [this.rule.jiraIssueType, jira.fields?.issuetype?.name].map(type => typeof type === 'string' ? type.trim().toLowerCase() : '');
    return this.overlapping.some(other => projects.includes(String(other.jiraProjectKey ?? '').toUpperCase()) &&
      types.some(type => !type || !other.jiraIssueType?.trim() || other.jiraIssueType.trim().toLowerCase() === type));
  }

  // --- Linking ---

  private async linkPair(pair: ProvenPair): Promise<void> {
    const { jira, fresh, evidence } = pair;
    const ids = { jiraKey: jira.key, freshId: fresh.id };
    this.handled.add(`J:${jira.id}`).add(`F:${fresh.id}`);
    const jiraIgnored = this.db.isRecordIgnored(this.rule.id, 'JIRA', jira.key, jira.id);
    const freshIgnored = this.db.isRecordIgnored(this.rule.id, 'FRESH', String(fresh.id));
    if (jiraIgnored && freshIgnored) {
      return this.outcome('IGNORED', ids, `${pairLabel(jira.key, fresh.id)} are proven a pair, but both were unlinked with re-creation suppressed; left unlinked`);
    }
    if (jiraIgnored || freshIgnored) {
      const [suppressed, other] = jiraIgnored ? [`Jira ${jira.key}`, `Freshworks #${fresh.id}`] : [`Freshworks #${fresh.id}`, `Jira ${jira.key}`];
      // The other record gets a counterpart only when the rule's direction discovers its side as new.
      if (this.rule.direction === (jiraIgnored ? 'JIRA_TO_FRESH' : 'FRESH_TO_JIRA')) {
        return this.outcome('IGNORED', ids, `${suppressed} is suppressed and the rule does not create counterparts for ${other}; left unlinked`);
      }
      return this.outcome('ATTENTION', ids, `${suppressed} is suppressed; ${other} may get a counterpart when the rule is enabled; link manually if wanted`);
    }

    // An open creation of this rule from either record ended in the other one (the pair proves it): store that result,
    // in the shape a creation stores it, so link() accepts the intent and its transaction removes it.
    const { jiraConnectionId, freshConnectionId } = this.clients;
    const resolvedIntent: Array<{ direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA'; sourceId: string }> = [];
    const reopen: Array<() => void> = [];
    for (const [direction, sourceId, connectionId, result] of [
      ['JIRA_TO_FRESH', jira.key, jiraConnectionId, fresh.ticket],
      ['FRESH_TO_JIRA', String(fresh.id), freshConnectionId, { id: jira.id, key: jira.key }]
    ] as const) {
      const intent = this.db.getCreationIntent(direction, sourceId, connectionId);
      if (intent && intent.integrationId === this.rule.id && intent.remoteResult === undefined && !intent.rejected) {
        this.db.setCreationIntentResult(direction, sourceId, result, connectionId);
        resolvedIntent.push({ direction, sourceId });
        reopen.push(() => this.db.clearCreationIntentResult(direction, sourceId, connectionId, result));
      }
    }

    let result: Awaited<ReturnType<ManualLinkService['link']>>;
    try {
      result = await this.ctx.retry([jiraConnectionId, freshConnectionId], () => this.ctx.manualLinks.link(this.rule.id,
        { jiraKey: jira.key, freshTicketId: fresh.id, initialDirection: 'NONE', pairingArtifacts: false, allowSubtaskMirroring: true }, this.ctx.actor,
        { skipScopeCheck: true, basis: this.basis, logDetails: { reconcileTaskId: this.ctx.task.id, evidence, ...(resolvedIntent.length ? { resolvedIntent } : {}) } })
        // The provider error behind a failed read, so the retry classifies it (a 429 pauses only its site).
        .catch((error: unknown) => { throw error instanceof ManualLinkError && error.cause !== undefined ? error.cause : error; }));
    } catch (error) {
      // Not linked: the intents resolved above are open again, so they keep blocking a second creation until reviewed.
      for (const undo of reopen) undo();
      this.stopIfCancelled(error);
      if (error instanceof ManualLinkError) return this.outcome('CONFLICT', ids, `${pairLabel(jira.key, fresh.id)}: ${error.message}`);
      return this.outcome('ERROR', ids, `${pairLabel(jira.key, fresh.id)} could not be linked: ${classifySyncError(error).sanitizedMessage}`);
    }
    const mirrored = result.subtasks || result.tasks
      ? `; ${result.subtasks} sub-tasks / ${result.tasks} tasks will be mirrored when the rule is enabled; check for edited mirrors` : '';
    this.outcome('LINKED', ids, `Linked by ${evidence === 'pairingToken' ? 'pairing token' : 'cross-reference fields'}${mirrored}`);
  }

  // --- Reads ---

  /** One provider read through the task's retry. */
  private read<T>(connectionId: string, run: () => Promise<T>): Promise<T> {
    return this.ctx.retry([connectionId], run);
  }

  /** A Jira issue with its comments; null when it does not exist. Follows a moved issue to its current key. */
  private async loadJira(key: string): Promise<JiraRecord | null> {
    let issue: JiraIssue;
    try { issue = await this.read(this.clients.jiraConnectionId, () => this.clients.jiraClient.getIssue(key)); } catch (error) {
      if (isNotFound(error)) { this.jiraKeys.set(key.toUpperCase(), null); return null; }
      throw error;
    }
    if (typeof issue?.key !== 'string' || issue.id == null) return null;
    this.jiraKeys.set(key.toUpperCase(), { id: String(issue.id), key: issue.key });
    const comments = await this.read(this.clients.jiraConnectionId, () => this.clients.jiraClient.getComments(issue.key));
    return { id: String(issue.id), key: issue.key, fields: issue.fields ?? {}, evidence: this.jiraEvidence(issue.fields, comments) };
  }

  /** A Freshworks ticket with its conversations; null when it does not exist or is deleted. */
  private async loadFresh(id: number): Promise<FreshRecord | null> {
    let ticket: FreshTicket;
    try { ticket = await this.read(this.clients.freshConnectionId, () => this.clients.freshClient.getTicket(id)); } catch (error) {
      if (isNotFound(error)) { this.freshGoneIds.set(id, true); return null; }
      throw error;
    }
    if (Number(ticket?.id) !== id || ticket.deleted === true) { this.freshGoneIds.set(id, true); return null; }
    this.freshGoneIds.set(id, false);
    const conversations = await this.read(this.clients.freshConnectionId, () => this.clients.freshClient.getConversations(id));
    return { id, ticket, evidence: this.freshEvidence(ticket, conversations) };
  }

  /** The issue a Jira key names now (a moved issue answers under its old key); null when there is none. */
  private async resolveJiraKey(key: string): Promise<{ id: string; key: string } | null> {
    const cached = this.jiraKeys.get(key.toUpperCase());
    if (cached !== undefined) return cached;
    let issue: JiraIssue | null;
    try { issue = await this.read(this.clients.jiraConnectionId, () => this.clients.jiraClient.getIssue(key)); } catch (error) {
      if (!isNotFound(error)) throw error;
      issue = null;
    }
    const resolved = issue && typeof issue.key === 'string' && issue.id != null ? { id: String(issue.id), key: issue.key } : null;
    this.jiraKeys.set(key.toUpperCase(), resolved);
    return resolved;
  }

  /** Whether a Freshworks ticket no longer exists (404 or deleted). */
  private async freshGone(id: number): Promise<boolean> {
    const cached = this.freshGoneIds.get(id);
    if (cached !== undefined) return cached;
    let gone: boolean;
    try {
      const ticket = await this.read(this.clients.freshConnectionId, () => this.clients.freshClient.getTicket(id));
      gone = Number(ticket?.id) !== id || ticket.deleted === true;
    } catch (error) {
      if (!isNotFound(error)) throw error;
      gone = true;
    }
    this.freshGoneIds.set(id, gone);
    return gone;
  }

  private jiraEvidence(fields: Record<string, unknown> | undefined, comments: unknown[]): Evidence<number> {
    const tokens = this.jiraBotId ? jiraPairingTokens(comments, this.jiraBotId) : { tokens: [], unparsed: false };
    return this.evidence(tokens, jiraTicketIdClaim(fields, this.rule.jiraCustomFieldForTicketId?.trim()));
  }

  private freshEvidence(ticket: FreshTicket, conversations: unknown[]): Evidence<string> {
    const tokens = this.freshBotId ? freshPairingTokens(conversations, this.freshBotId) : { tokens: [], unparsed: false };
    return this.evidence(tokens, freshIssueKeyClaim(ticket, this.rule.freshCustomFieldForIssueKey?.trim()));
  }

  /** Drops the tokens of links an operator removed (remembering whom they named); splits this rule's from the others. */
  private evidence<P>(parsed: PairingTokens<P>, field: P | null): Evidence<P> {
    const evidence: Evidence<P> = { tokens: [], field, unparsed: parsed.unparsed, otherRules: [], removed: [] };
    for (const token of parsed.tokens) {
      if (this.removedLinkIds.has(token.linkId)) evidence.removed.push(token.partner);
      else if (token.ruleId === this.rule.id) evidence.tokens.push({ linkId: token.linkId, partner: token.partner });
      else if (!evidence.otherRules.includes(token.ruleId)) evidence.otherRules.push(token.ruleId);
    }
    return evidence;
  }

  // --- Local state ---

  /**
   * Linked in the rule's Jira connection (by key or issue id, any rule) or through a same-site connection: true. The
   * holder instead when that link's connection cannot be read (it may be another site): the record is reported, not skipped.
   */
  private jiraLinked(key: string, issueId: string): boolean | SameSiteHolder {
    const connectionId = this.clients.jiraConnectionId;
    if (this.db.getSyncLinkByJiraKey(connectionId, key) || findExistingLinkByJiraId(this.db, connectionId, issueId)) return true;
    return this.jiraHasSiblings && sameSiteLink(this.db.findSameSiteHolder('JIRA', connectionId, key, issueId));
  }

  /** As jiraLinked, for a Freshworks ticket. */
  private freshLinked(id: number): boolean | SameSiteHolder {
    const connectionId = this.clients.freshConnectionId;
    if (this.db.getSyncLinkByFreshId(connectionId, id)) return true;
    return this.freshHasSiblings && sameSiteLink(this.db.findSameSiteHolder('FRESH', connectionId, String(id)));
  }

  /**
   * A Jira record without evidence is reported only when the rule syncs Jira -> Freshworks and the record is not
   * suppressed: only then does enabling the rule create a counterpart for it.
   */
  private jiraSilent(x: JiraRecord): boolean {
    return this.rule.direction === 'FRESH_TO_JIRA' || this.db.isRecordIgnored(this.rule.id, 'JIRA', x.key, x.id);
  }

  private reportNoEvidence(ids: { jiraKey?: string; freshId?: number }, silent: boolean, what: string): void {
    if (silent) { this.processed++; this.save(); return; }
    const record = ids.jiraKey ? `Jira ${ids.jiraKey}` : `Freshworks #${ids.freshId}`;
    const counterpart = ids.jiraKey ? 'a Freshworks ticket' : 'a Jira issue';
    this.outcome('NO_EVIDENCE', ids, `${record} ${what}: enabling the rule creates ${counterpart} for it unless its filters exclude it`);
  }

  private checkRunning(): void {
    if (!this.ctx.isRunning()) throw new ReconcileStoppedError('Link reconcile cancelled');
  }

  /** Rethrows when the task was cancelled (the error then only reports that). */
  private stopIfCancelled(error: unknown): void {
    if (error instanceof ReconcileStoppedError || !this.ctx.isRunning()) throw error;
  }

  /** Records one candidate's outcome: counters, the task's diagnostics and, unless it was linked, an Activity log entry. */
  private outcome(outcome: Outcome, ids: { jiraKey?: string; freshId?: number }, reason: string): void {
    this.processed++;
    if (outcome === 'LINKED') this.linked++;
    else if (outcome === 'CONFLICT' || outcome === 'ATTENTION' || outcome === 'ERROR') this.review++;
    else if (outcome === 'NO_EVIDENCE') this.noEvidence++;
    const itemKey = ids.jiraKey && ids.freshId ? `${ids.jiraKey} ↔ #${ids.freshId}` : ids.jiraKey ?? `#${ids.freshId}`;
    const status = outcome === 'LINKED' ? 'SYNCED' : outcome === 'NO_EVIDENCE' || outcome === 'IGNORED' ? 'SKIPPED' : 'FAILED';
    const needsReview = outcome === 'CONFLICT' || outcome === 'ATTENTION';
    this.diagnostics.push({ itemKey, status, reason: needsReview ? `Needs manual review: ${reason}` : reason, timestamp: new Date().toISOString() });
    if (this.diagnostics.length > 100) this.diagnostics.shift();
    if (outcome === 'ERROR') {
      this.errors.push(reason);
      if (this.errors.length > 50) this.errors.shift();
    }
    if (outcome !== 'LINKED') {
      this.db.addLog({
        id: crypto.randomUUID(), integrationId: this.rule.id, jiraKey: ids.jiraKey, freshId: ids.freshId, triggerSource: 'MANUAL', action: 'RECONCILE',
        status: outcome === 'ERROR' ? 'FAILED' : 'SKIPPED', message: `Reconcile: ${needsReview ? 'needs manual review: ' : ''}${reason}`,
        ...(outcome === 'ERROR' ? { error: reason } : {}), payload: { reconcileTaskId: this.ctx.task.id, outcome }
      });
    }
    this.save();
  }

  /** Writes the counters, errors and diagnostics (and the final status) to the task row. */
  private save(status?: 'COMPLETED' | 'FAILED' | 'CANCELLED'): void {
    this.db.updateMigrationProgress(this.ctx.task.id, {
      ...(status ? { status } : {}), totalItems: this.total, processedItems: this.processed, successItems: this.linked, failedItems: this.review,
      errors: this.errors.slice(-50), diagnostics: this.diagnostics.slice(-100)
    });
  }

  private log(status: 'SUCCESS' | 'FAILED' | 'SKIPPED', message: string, error?: string): void {
    this.db.addLog({ id: crypto.randomUUID(), integrationId: this.rule.id, triggerSource: 'MANUAL', action: 'RECONCILE', status, message,
      ...(error ? { error } : {}), payload: { reconcileTaskId: this.ctx.task.id } });
  }
}
