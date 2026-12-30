import crypto from 'node:crypto';
import type { EntityFieldSnapshot, FreshTicket, IntegrationRule, JiraIssue, SyncLink } from '../../types/index.js';
import { DELETION_NOTE_EFFECT } from '../../db/database.js';
import { stampRunRuleVersion } from '../../db/logRun.js';
import { adfToText, textToAdf } from '../jira/adfHelper.js';
import { currentTrace } from '../trace/traceContext.js';
import { addFreshResolveFields, closesFreshTicket } from './freshResolveFields.js';
import type { IntegrationClients, SyncHandlerContext } from './handlerContext.js';
import { acquireRecordLocks, assertWithinSchedule } from './handlerSteps.js';
import { JiraTransitionUnavailableError, jiraTransitionOptions, transitionJiraIssue } from './jiraTransitions.js';
import { buildFreshBaseline, buildJiraBaseline, fieldsChangedSince, jiraStatusCategory, recordFreshWrite, recordJiraWrite, snapshotFieldChanges } from './linkSnapshots.js';
import { startFreshDatesAtLocalMidnight } from './ruleMapping.js';
import { effectIdentity, escapeHtml, requireMarkerlessTargetBot } from './sideEffectHelpers.js';
import { deliverSideEffect, sideEffectKey } from './sideEffectRecovery.js';

/** The rule's `onRemoteDelete`: what happens to the surviving record of a pair whose other record was deleted (Project Pitfalls §56). */

/**
 * How long after a job met the 404 the records are read again before the policy writes anything. A 404 also comes from a
 * file, a permission changed for a moment or a ticket trashed by mistake; none of them may close the other record.
 */
export const REMOTE_DELETION_DELAY_MS = 15 * 60_000;

/** Whether the rule does more than mark a pair whose record was deleted. */
export function hasDeletionPolicy(rule: IntegrationRule | null): rule is IntegrationRule {
  return Boolean(rule?.onRemoteDelete) && rule!.onRemoteDelete !== 'MARK_MISSING';
}

/** A record read from its own endpoint; null when it answers 404. Any other failure propagates, so the job is retried. */
async function readRecord<T>(read: Promise<T>): Promise<T | null> {
  try { return await read; }
  catch (error: any) {
    if ((error?.response?.status ?? error?.status) === 404) return null;
    throw error;
  }
}

/** One pair with exactly one record left. */
interface Survivor {
  rule: IntegrationRule;
  link: SyncLink;
  clients: IntegrationClients;
  /** What happened to the other record, for the note and the logs. */
  reason: string;
  /** The record that is left: the issue when the ticket is gone, else the ticket. */
  issue: JiraIssue | null;
  ticket: FreshTicket | null;
}

/**
 * Runs a REMOTE_DELETION job: reads both records of a marked pair again and, when exactly one of them is gone, applies
 * the rule's policy to the other one, once per mark. The policy stays PENDING, for the next linked sweep to queue again,
 * while the rule is off or the deletion cannot be confirmed. The mark itself belongs to the queue worker.
 */
export async function applyDeletionPolicy(ctx: SyncHandlerContext, integrationId: string, linkId: string): Promise<void> {
  const { db } = ctx;
  /** The stored rule while it has a policy to apply. */
  const activeRule = () => {
    const stored = db.getIntegration(integrationId);
    return stored?.enabled && hasDeletionPolicy(stored) ? stored : null;
  };
  const before = activeRule();
  const link = db.getSyncLinkById(integrationId, linkId);
  const state = link?.metadata?.missingRemote?.policy;
  if (!link || !before || (state !== 'PENDING' && state !== 'FOUND')) {
    currentTrace()?.info('Deletion policy not applied: the rule is off or only marks pairs, or the pair is no longer waiting for it');
    return;
  }
  // A job that was queued before the policy started (by a sweep, or for an earlier mark) comes too early for a second look.
  const notBefore = new Date(link.metadata?.missingRemote?.notBefore ?? 0);
  if (state === 'PENDING' && Date.now() < notBefore.getTime()) {
    currentTrace()?.info(`Deletion policy not applied yet: it waits until ${notBefore.toISOString()}`);
    return db.enqueueRemoteDeletion(link, notBefore);
  }
  assertWithinSchedule(before, 'POLLING');
  const clients = ctx.getClients(integrationId);
  if (!clients) throw new Error('Jira or Freshworks connection is missing');

  // Everything is read under the lock, so no run of the pair writes between these reads and the policy's writes.
  const lockKey = `link:${link.id}`;
  acquireRecordLocks(ctx, [lockKey], ctx.lockMark());
  try {
    const [issue, read] = await Promise.all([
      readRecord(clients.jiraClient.getIssue(link.jiraIssueKey)), readRecord(clients.freshClient.getTicket(link.freshTicketId))
    ]);
    const ticket = read?.deleted === true ? null : read;
    // The rule as it is now, here and after the last read: one switched off or changed meanwhile is not applied as it was,
    // and a policy that its save cancelled is not started again.
    const goneMeanwhile = 'Deletion policy not applied: the rule was switched off or changed meanwhile';
    if (!activeRule()) {
      currentTrace()?.info(goneMeanwhile);
      return;
    }
    if (issue && ticket) {
      // The 404 came from something else. The mark stays, as on a rule without a policy, and keeps the pair out of the sweeps,
      // so they queue this job in its place: a later deletion would go unnoticed.
      currentTrace()?.info('Deletion policy not applied: both records exist');
      return db.setDeletionPolicyState(link.id, 'FOUND');
    }
    if (state === 'FOUND') {
      currentTrace()?.info('A record is missing now: the policy runs after a second look');
      return db.startDeletionPolicy(link, new Date(Date.now() + REMOTE_DELETION_DELAY_MS));
    }
    // Jira answers 404 for an issue the account may not see, too. Losing the whole project (its permissions changed, or it was
    // removed) must not close every ticket of the rule.
    const hidden = !issue && !await clients.jiraClient.canBrowseProject(link.jiraIssueKey.replace(/-\d+$/, ''));
    if (!issue && !hidden && await readRecord(clients.jiraClient.getIssue(link.jiraIssueKey))) {
      // The access came back between the two answers. The policy stays PENDING: the next check reads both records again.
      currentTrace()?.info('Deletion policy not applied: the Jira issue can be read again');
      return;
    }

    const rule = activeRule();
    if (!rule) {
      currentTrace()?.info(goneMeanwhile);
      return;
    }
    stampRunRuleVersion(db, rule.id);
    const skipped = (message: string) => db.addLog({ id: crypto.randomUUID(), integrationId: rule.id, jiraKey: link.jiraIssueKey,
      freshId: link.freshTicketId, triggerSource: 'POLLING', action: 'RECONCILE', status: 'SKIPPED', message });
    // Before anything ends the policy: a record that is only hidden can be the one to act on later.
    const doubt = link.metadata?.creationRecoveryNeedsReview ? 'the pair needs review'
      : hidden ? 'the account cannot browse the Jira project, so the issue may still exist' : null;
    if (doubt) {
      const message = `Deletion policy not applied to Jira ${link.jiraIssueKey} <-> Freshworks #${link.freshTicketId}: ${doubt}; the linked-record checks try again`;
      if (!db.hasLogMessage(rule.id, link.jiraIssueKey, message)) skipped(message);
      return;
    }
    // A deletion travels like any other change: only in a direction the rule syncs.
    if ((issue && rule.direction === 'JIRA_TO_FRESH') || (ticket && rule.direction === 'FRESH_TO_JIRA')) {
      skipped(`Deletion policy: ${issue ? `Freshworks #${link.freshTicketId} was deleted, but the rule does not sync Freshworks → Jira`
        : `Jira ${link.jiraIssueKey} was deleted, but the rule does not sync Jira → Freshworks`}; the other record is left as it is`);
      return db.setDeletionPolicyState(link.id, 'DONE');
    }
    if (!issue && !ticket) {
      skipped(`Deletion policy: Jira ${link.jiraIssueKey} and Freshworks #${link.freshTicketId} are both deleted; nothing is left to update`);
      return db.setDeletionPolicyState(link.id, 'DONE');
    }

    const product = db.getFreshConnectionConfig(clients.freshConnectionId)?.platform === 'freshdesk' ? 'Freshdesk' : 'Freshservice';
    const survivor: Survivor = { rule, link, clients, issue, ticket,
      reason: issue ? `${product} ticket #${link.freshTicketId} was deleted${read ? ' (it is in the trash)' : ''}`
        : `Jira issue ${link.jiraIssueKey} was deleted, or the sync account can no longer see it` };
    const close = rule.onRemoteDelete === 'CLOSE_COUNTERPART';
    // The note first: a note added to a closed ticket can reopen it through the helpdesk's own automations.
    const noteKey = close && !rule.remoteDeleteClose?.addNote ? null : await addDeletionNote(ctx, survivor);
    if (close) {
      let now: Pick<Survivor, 'issue' | 'ticket'> = survivor;
      if (noteKey) {
        // An automation can have reopened the record because of the note, and the operator can have taken the closing back.
        now = issue ? { issue: await clients.jiraClient.getIssue(link.jiraIssueKey), ticket: null }
          : { issue: null, ticket: await clients.freshClient.getTicket(link.freshTicketId) };
        if (activeRule()?.onRemoteDelete !== 'CLOSE_COUNTERPART') {
          currentTrace()?.info(goneMeanwhile);
          return;
        }
      }
      await closeSurvivor(ctx, survivor, now);
    }
    db.setDeletionPolicyState(link.id, 'DONE');
    // Last: until then a repeated job knows about its note by the reservation, also on a rule that writes no markers.
    if (noteKey) {
      db.completeSideEffectIntent(noteKey);
      db.deleteUnacceptedSideEffectIntent(noteKey);
    }
  } finally {
    ctx.releaseLock(lockKey);
  }
}

/** Posts one internal note about the deletion on the surviving record; returns the key of its reservation. */
async function addDeletionNote({ db }: SyncHandlerContext, { rule, link, clients, reason, issue }: Survivor): Promise<string> {
  const { jiraClient, freshClient } = clients;
  // One note per mark: a record that came back and was deleted again is a new deletion.
  const identity = effectIdentity(DELETION_NOTE_EFFECT, rule.id, link.id, `${issue ? 'FRESH' : 'JIRA'}:${link.metadata!.missingRemote!.since}`);
  const key = sideEffectKey(identity);
  const signed = rule.technicalSignaturesEnabled !== false;
  const text = `${reason}. This ${issue ? 'issue' : 'ticket'} is no longer synchronized.`;
  const log = (status: 'SUCCESS' | 'SKIPPED', message: string) => db.addLog({ id: crypto.randomUUID(), integrationId: rule.id,
    jiraKey: link.jiraIssueKey, freshId: link.freshTicketId, triggerSource: 'POLLING', action: 'SYNC_COMMENTS', status, message });
  const target = issue ? `Jira ${link.jiraIssueKey}` : `Freshworks #${link.freshTicketId}`;
  const find = async (): Promise<any[]> => issue
    ? (await jiraClient.getComments(link.jiraIssueKey)).filter(item => adfToText(item.body).includes(identity.marker))
    : (await freshClient.getConversations(link.freshTicketId)).filter(item => String(item.body || item.body_text || '').includes(identity.marker));
  // An earlier attempt got no clear answer and left no note to find. Never post it again, and never hold the policy up for it.
  const reserved = db.getSideEffectIntent(key);
  if (reserved && !reserved.remoteResult && !(await find()).length) {
    const message = `The internal note on ${target} got no clear answer and was not found, so it may be missing: ${reason}`;
    if (!db.hasLogMessage(rule.id, link.jiraIssueKey, message)) log('SKIPPED', message);
    return key;
  }
  // Its marker, or the bot account on a rule without markers, keeps the note from being copied if the deleted record comes back.
  await deliverSideEffect<any>({ db, identity, find,
    prepare: async () => { requireMarkerlessTargetBot(db, rule, issue ? 'JIRA' : 'FRESH'); },
    create: () => issue ? jiraClient.addComment(link.jiraIssueKey, textToAdf(signed ? `${text}\n\n${identity.marker}` : text), true)
      : freshClient.addNote(link.freshTicketId, `${escapeHtml(text)}${signed ? `<br/><br/>${escapeHtml(identity.marker)}` : ''}`, true)
  });
  // Not when only the close is repeated.
  if (!reserved?.remoteResult) log('SUCCESS', `Added an internal note to ${target}: ${reason}`);
  return key;
}

/**
 * The baseline of a survivor after its close: `recorded` (the baseline with the status in it) with the other fields the
 * close changed, from `before` to `after` (a resolution, an assignee set by the workflow).
 */
function withCloseChanges(recorded: EntityFieldSnapshot | undefined, before: EntityFieldSnapshot, after: EntityFieldSnapshot): EntityFieldSnapshot {
  const next: Record<string, any> = { ...recorded, customFields: { ...recorded?.customFields } };
  const now: Record<string, any> = after;
  for (const { field } of snapshotFieldChanges(before, after)) {
    if (field.startsWith('customFields.')) {
      const key = field.slice('customFields.'.length);
      next.customFields[key] = after.customFields?.[key];
    } else {
      next[field] = now[field];
      if (now[`${field}Mapping`]) next[`${field}Mapping`] = now[`${field}Mapping`];
    }
  }
  return next;
}

/**
 * Moves the surviving record to the status of `remoteDeleteClose`; one that is already closed stays as it is. The status
 * it has afterwards goes into its baseline, with whatever the close changed, or the next poll would take that for an edit
 * and send it to the deleted record. Nothing else does: an edit of the survivor that was never delivered stays one, for
 * the day the record comes back. `now` is the record after the note: what an automation changed because of it belongs to
 * the policy, too.
 */
async function closeSurvivor({ db }: SyncHandlerContext, { rule, link, clients, reason, issue, ticket }: Survivor, now: Pick<Survivor, 'issue' | 'ticket'>): Promise<void> {
  const { jiraClient, freshClient } = clients;
  const log = (status: 'SUCCESS' | 'SKIPPED', message: string) => db.addLog({ id: crypto.randomUUID(), integrationId: rule.id,
    jiraKey: link.jiraIssueKey, freshId: link.freshTicketId, triggerSource: 'POLLING', action: issue ? 'UPDATE_ISSUE' : 'UPDATE_TICKET', status, message });
  if (issue) {
    const target = rule.remoteDeleteClose?.jiraStatus;
    if (!target) throw new Error('The rule names no Jira status for the issue of a deleted ticket');
    let current = now.issue!;
    if (jiraStatusCategory(current.fields?.status) === 'done') log('SKIPPED', `Jira ${link.jiraIssueKey} is already closed; ${reason}`);
    else {
      try {
        await transitionJiraIssue(jiraClient, link.jiraIssueKey, target, jiraTransitionOptions(rule, link.freshTicketId));
        log('SUCCESS', `Moved Jira ${link.jiraIssueKey} to "${target}": ${reason}`);
      } catch (error) {
        // The workflow decides that, not a retry (Project Pitfalls §30).
        if (!(error instanceof JiraTransitionUnavailableError)) throw error;
        log('SKIPPED', `Jira ${link.jiraIssueKey} was not closed: ${error.message}; ${reason}`);
      }
      current = await jiraClient.getIssue(link.jiraIssueKey);
    }
    recordJiraWrite(link, rule, {}, undefined, current.fields?.status?.name, current);
    // The recorder clears the checksum. With nothing else to deliver it is known, and the next poll ends at it.
    const { snapshot, checksum } = buildJiraBaseline(current, rule);
    link.metadata = { ...link.metadata, jiraSnapshot: withCloseChanges(link.metadata?.jiraSnapshot, buildJiraBaseline(issue, rule).snapshot, snapshot) };
    if (!fieldsChangedSince(link.metadata.jiraSnapshot, snapshot)) link.jiraChecksum = checksum;
  } else {
    const target = rule.remoteDeleteClose?.freshStatus;
    if (!target) throw new Error('The rule names no Freshworks status for the ticket of a deleted issue');
    let current = now.ticket!;
    let update: Parameters<typeof freshClient.updateTicket>[1] = { status: current.status };
    if ([4, 5, target, ...(rule.freshClosedStatuses ?? [])].includes(Number(current.status))) log('SKIPPED', `Freshworks #${link.freshTicketId} is already closed; ${reason}`);
    else {
      update = { status: target };
      const closes = closesFreshTicket(update);
      if (closes) {
        addFreshResolveFields(update, rule.freshResolveFields, current, link.jiraIssueKey);
        await startFreshDatesAtLocalMidnight(update.customFields ?? {}, freshClient, rule.freshWorkspaceId);
      }
      await freshClient.updateTicket(link.freshTicketId, update, { bypassMandatory: closes && rule.freshBypassMandatoryOnResolve === true });
      log('SUCCESS', `Moved Freshworks #${link.freshTicketId} to status ${target}: ${reason}`);
      current = await freshClient.getTicket(link.freshTicketId);
    }
    recordFreshWrite(link, rule, update, current);
    const { snapshot, checksum } = buildFreshBaseline(current, rule);
    link.metadata = { ...link.metadata, freshSnapshot: withCloseChanges(link.metadata?.freshSnapshot, buildFreshBaseline(ticket!, rule).snapshot, snapshot) };
    if (!fieldsChangedSince(link.metadata.freshSnapshot, snapshot)) link.freshChecksum = checksum;
  }
  db.saveSyncLink(link);
}
