import crypto from 'node:crypto';
import type { AppDatabase } from '../../db/database.js';
import type { JiraClient } from '../jira/jiraClient.js';
import type { FreshClient } from '../freshservice/freshClient.js';
import { adfToText } from '../jira/adfHelper.js';
import type { IntegrationRule, JiraIssue, SyncedTask, SyncLog } from '../../types/index.js';
import { isWithinSchedule, ScheduleDeferredError } from './scheduleHelper.js';
import { deliverSideEffect, sideEffectKey, throwSideEffectFailures } from './sideEffectRecovery.js';
import { completeEffect, effectIdentity, hasPendingSideEffectMarker, itemFailure } from './sideEffectHelpers.js';
import { ensureJiraStatus } from './jiraTransitions.js';
import { classifySyncError } from '../queue/errorClassifier.js';
import { stampRunRuleVersion } from '../../db/logRun.js';
import { currentTrace } from '../trace/traceContext.js';
import { tracePass } from '../trace/tracePass.js';
import { traceText } from '../trace/traceValues.js';
import { traceDetail } from './handlerSteps.js';

/** Jira sub-task and Freshworks child-task mirroring in both directions. */

/**
 * Why the sub-task settings of a rule do not mirror Jira sub-tasks to Freshworks tasks, or null when they do. The
 * decision behind the parent sweep; the trace names this reason (Project Pitfalls §48).
 */
export function jiraSubtaskSettingOffReason(integration: IntegrationRule): string | null {
  if (!integration.subtaskSync?.enabled) return 'sub-task sync is off in the rule';
  if (integration.subtaskSync.direction === 'FRESH_TO_JIRA') return 'sub-task sync of the rule is one-way Freshworks → Jira';
  return null;
}

/** Why a rule does not mirror a Jira sub-task in its own run (rule state, then the sub-task settings), or null. */
export function jiraSubtaskOffReason(integration: IntegrationRule): string | null {
  if (!integration.enabled) return 'the rule is disabled';
  if (integration.direction === 'FRESH_TO_JIRA') return 'the rule is one-way Freshworks → Jira';
  return jiraSubtaskSettingOffReason(integration);
}

/** Why a rule does not mirror Freshworks tasks to Jira sub-tasks, or null when it does. */
export function freshTasksOffReason(integration: IntegrationRule): string | null {
  if (!integration.subtaskSync?.enabled) return 'sub-task sync is off in the rule';
  if (integration.subtaskSync.direction === 'JIRA_TO_FRESH') return 'sub-task sync of the rule is one-way Jira → Freshworks';
  return null;
}

/** A single-record run that ends as a skip: INFO line with the reason and the SKIPPED outcome hint. */
function traceSubtaskSkip(build: () => { reason: string; data?: Record<string, unknown> }): void {
  traceDetail(trace => {
    const { reason, data } = build();
    trace.info(`[decision] SKIPPED: ${reason}`, data);
    trace.hint('SKIPPED', reason);
  });
}

/** Names a failed item's error in the trace without its full text. */
const traceError = (error: unknown): string => {
  try { return traceText(String((error as { message?: unknown })?.message ?? error), 300); } catch { return '[unreadable error]'; }
};

export async function handleJiraSubtask(
  db: AppDatabase,
  subtaskIssue: JiraIssue,
  jiraClient: JiraClient,
  freshClient: FreshClient,
  jiraConnectionId: string,
  integrationId?: string,
  triggerSource: SyncLog['triggerSource'] = 'POLLING'
): Promise<boolean> {
  const parentKey = subtaskIssue.fields?.parent?.key;
  if (!parentKey) {
    traceSubtaskSkip(() => ({ reason: `${subtaskIssue.key} has no parent issue, so there is no Freshworks ticket to add a task to` }));
    return false;
  }

  const parentLink = db.getSyncLinkByJiraKey(jiraConnectionId, parentKey);
  if (!parentLink) {
    traceSubtaskSkip(() => ({ reason: `parent ${parentKey} is not linked to a Freshworks ticket yet; the sub-task ${subtaskIssue.key} will sync once the parent is linked`, data: { parentKey } }));
    return false;
  }
  if (integrationId && integrationId !== parentLink.integrationId) {
    traceSubtaskSkip(() => ({ reason: `parent ${parentKey} is linked under another rule (${parentLink.integrationId}), not this rule (${integrationId})`, data: { parentKey, parentRuleId: parentLink.integrationId, ruleId: integrationId } }));
    return false;
  }

  const integration = db.getIntegration(parentLink.integrationId);
  if (!integration) {
    traceSubtaskSkip(() => ({ reason: `the rule ${parentLink.integrationId} of parent ${parentKey} no longer exists`, data: { parentKey, parentRuleId: parentLink.integrationId } }));
    return false;
  }
  const offReason = jiraSubtaskOffReason(integration);
  if (offReason !== null) {
    traceSubtaskSkip(() => ({ reason: `${offReason} (rule ${integration.id})`, data: { parentKey, ruleId: integration.id } }));
    return false;
  }
  stampRunRuleVersion(db, integration.id);

  if (triggerSource !== 'MANUAL' && triggerSource !== 'MIGRATION') {
    const schedule = isWithinSchedule(integration);
    if (!schedule.allowed && schedule.nextAvailable) throw new ScheduleDeferredError(schedule.reason || 'Outside schedule', schedule.nextAvailable);
  }

  const subtaskKey = subtaskIssue.key;
  const summary = subtaskIssue.fields?.summary || 'Subtask';
  const jiraStatus = subtaskIssue.fields?.status?.name?.toLowerCase() || '';

  const taskStatus = jiraTaskStatus(jiraStatus);
  currentTrace()?.debug(`Jira status "${jiraStatus}" → Freshworks task status ${taskStatus}`, { jiraStatus, taskStatus });

  try {
    const existing = db.getSyncedTaskByJiraKey(subtaskKey, jiraConnectionId);
    if (existing) completeEffect(db, 'TASK_JIRA_TO_FRESH', integration.id, parentLink.id, subtaskKey);

    if (!existing) {
      if (hasPendingSideEffectMarker(db, adfToText(subtaskIssue.fields?.description), integration.id, parentLink.id)) {
        traceSubtaskSkip(() => ({ reason: `a side-effect marker for ${subtaskKey} is still pending, so its Freshworks task may already exist; recovery decides first`, data: { parentKey, ruleId: integration.id } }));
        return false;
      }
      const createdTask = await createFreshTaskWithRecovery(db, freshClient, parentLink.freshTicketId, parentLink.id, integration, subtaskKey, `[${subtaskKey}] ${summary}`, taskStatus, { title: summary, status: jiraStatus });

      db.saveSyncedTask({
        id: crypto.randomUUID(),
        syncLinkId: parentLink.id,
        jiraSubtaskKey: subtaskKey,
        freshTaskId: createdTask.id,
        freshTicketId: parentLink.freshTicketId,
        status: createdTask.sourceSnapshot.freshSnapshot.status,
        lastSyncedAt: new Date().toISOString(),
        metadata: {
          origin: 'JIRA',
          jiraSnapshot: createdTask.sourceSnapshot.jiraSnapshot,
          freshSnapshot: createdTask.sourceSnapshot.freshSnapshot
        }
      });

      completeEffect(db, 'TASK_JIRA_TO_FRESH', integration.id, parentLink.id, subtaskKey);

      db.addLog({
        id: crypto.randomUUID(),
        integrationId: integration.id,
        jiraKey: subtaskKey,
        freshId: parentLink.freshTicketId,
        triggerSource,
        action: 'SYNC_SUBTASK',
        status: 'SUCCESS',
        message: `Created Freshworks task #${createdTask.id} for Jira subtask ${subtaskKey}`
      });
      currentTrace()?.info(`Created Freshworks task #${createdTask.id} for sub-task ${subtaskKey} on ticket #${parentLink.freshTicketId}`);
    } else {
      if (!await updateFreshTaskFromJira(db, existing, summary, jiraStatus, taskStatus, freshClient)) {
        currentTrace()?.hint('NO_CHANGE', `Freshworks task #${existing.freshTaskId} already matches sub-task ${subtaskKey}`);
        return true;
      }

      db.addLog({
        id: crypto.randomUUID(),
        integrationId: integration.id,
        jiraKey: subtaskKey,
        freshId: parentLink.freshTicketId,
        triggerSource,
        action: 'SYNC_SUBTASK',
        status: 'SUCCESS',
        message: `Updated Freshworks task #${existing.freshTaskId} for Jira subtask ${subtaskKey}`
      });
      currentTrace()?.info(`Updated Freshworks task #${existing.freshTaskId} for sub-task ${subtaskKey}`);
    }
    return true;
  } catch (err: any) {
    const classification = classifySyncError(err);
    // A rate limit is a deferral: the queue runs the subtask again after the site's pause (Project Pitfalls §20).
    if (classification.category === 'RATE_LIMIT') throw err;
    db.addLog({
      id: crypto.randomUUID(),
      integrationId: integration.id,
      jiraKey: subtaskKey,
      freshId: parentLink.freshTicketId,
      triggerSource,
      action: 'SYNC_SUBTASK',
      status: 'FAILED',
      message: `Failed to sync subtask ${subtaskKey}`,
      error: classification.sanitizedMessage
    });
    throw err;
  }
}

/** Shares source baselines between direct subtask polls and parent resource sweeps. */
export async function updateFreshTaskFromJira(
  db: AppDatabase,
  existing: SyncedTask, summary: string, jiraStatus: string, taskStatus: number, freshClient: FreshClient
): Promise<boolean> {
  const subtaskKey = existing.jiraSubtaskKey;
  // Older rows lack a source baseline. Observe both sides before allowing a
  // write: Jira's default To Do is not evidence that a completed Fresh task reopened.
  if (!existing.metadata?.jiraSnapshot) {
    const tasks = await freshClient.getTasks(existing.freshTicketId);
    const task = tasks.find((candidate: any) => candidate.id === existing.freshTaskId);
    existing.metadata = {
      ...existing.metadata,
      jiraSnapshot: { title: summary, status: jiraStatus },
      freshSnapshot: task
        ? { title: task.title, status: String(task.status) }
        : { status: existing.status }
    };
    if (task) existing.status = String(task.status);
    db.saveSyncedTask(existing);
    return false;
  }

  const baseline = existing.metadata.jiraSnapshot;
  const payload: { title?: string; status?: number } = {};
  if (summary !== baseline.title) {
    payload.title = existing.metadata.origin === 'FRESH' ? summary : `[${subtaskKey}] ${summary}`;
  }
  // An absent status baseline means creation was saved before Jira could be
  // read. The first observed workflow status establishes a baseline only.
  if (baseline.status !== undefined && jiraStatus !== baseline.status) payload.status = taskStatus;
  if (Object.keys(payload).length) {
    await freshClient.updateTask(existing.freshTicketId, existing.freshTaskId, payload);
    existing.status = payload.status === undefined ? existing.status : String(payload.status);
    existing.metadata.freshSnapshot = {
      ...existing.metadata.freshSnapshot,
      ...(payload.title === undefined ? {} : { title: payload.title }),
      status: existing.status
    };
  }
  existing.metadata.jiraSnapshot = { title: summary, status: jiraStatus };
  existing.lastSyncedAt = new Date().toISOString();
  db.saveSyncedTask(existing);
  return Object.keys(payload).length > 0;
}

export function jiraTaskStatus(status: string): number {
  if (['done', 'resolved', 'closed'].some(value => status.includes(value))) return 3;
  if (['progress', 'doing'].some(value => status.includes(value))) return 2;
  return 1;
}

export async function syncJiraSubtasksToFresh(
  db: AppDatabase,
  parentIssue: JiraIssue,
  freshTicketId: number,
  syncLinkId: string,
  freshClient: FreshClient,
  integration: IntegrationRule,
  jiraClient: JiraClient
): Promise<void> {
  const offReason = jiraSubtaskSettingOffReason(integration);
  if (offReason !== null) {
    currentTrace()?.info(`Jira sub-tasks → Freshworks tasks: not synced, ${offReason}`);
    return;
  }
  const subtasks = parentIssue.fields?.subtasks || [];
  const failures: unknown[] = [];
  const pass = tracePass('Jira sub-tasks → Freshworks tasks');
  for (const reference of subtasks) {
    try {
      const existing = db.getSyncedTaskByJiraKey(reference.key, integration.jiraConnectionId ?? '');
      // Parent listings may contain sparse child references. Read once for both
      // creation and updates so absent fields cannot become destructive values.
      const sub = reference.fields?.summary === undefined || reference.fields?.status?.name === undefined ||
        (!existing && reference.fields?.description === undefined)
        ? await jiraClient.getIssue(reference.key) : reference;
      if (existing) completeEffect(db, 'TASK_JIRA_TO_FRESH', integration.id, syncLinkId, sub.key);
      if (existing) {
        const status = sub.fields?.status?.name?.toLowerCase() || '';
        const changed = await updateFreshTaskFromJira(db, existing, sub.fields?.summary || 'Subtask',
          status, jiraTaskStatus(status), freshClient);
        if (changed) pass?.item('updated', { msg: `Updated Freshworks task #${existing.freshTaskId} for sub-task ${sub.key}`, data: { status, taskStatus: jiraTaskStatus(status) } });
        else pass?.item('unchanged');
      }
      if (!existing) {
        const description = sub.fields?.description;
        if (hasPendingSideEffectMarker(db, adfToText(description), integration.id, syncLinkId)) {
          pass?.item('skipped (pending side-effect marker)', { msg: `Sub-task ${sub.key} skipped: a side-effect marker is still pending, recovery decides first` });
          continue;
        }
        const subStatus = sub.fields?.status?.name?.toLowerCase() || '';
        const taskStatus = jiraTaskStatus(subStatus);

        const createdTask = await createFreshTaskWithRecovery(db, freshClient, freshTicketId, syncLinkId, integration, sub.key, `[${sub.key}] ${sub.fields?.summary || ''}`, taskStatus, { title: sub.fields?.summary || '', status: subStatus });

        db.saveSyncedTask({
          id: crypto.randomUUID(),
          syncLinkId,
          jiraSubtaskKey: sub.key,
          freshTaskId: createdTask.id,
          freshTicketId,
          status: createdTask.sourceSnapshot.freshSnapshot.status,
          lastSyncedAt: new Date().toISOString(),
          metadata: {
            origin: 'JIRA',
            jiraSnapshot: createdTask.sourceSnapshot.jiraSnapshot,
            freshSnapshot: createdTask.sourceSnapshot.freshSnapshot
          }
        });
        completeEffect(db, 'TASK_JIRA_TO_FRESH', integration.id, syncLinkId, sub.key);
        pass?.item('created', { msg: `Created Freshworks task #${createdTask.id} for sub-task ${sub.key}`, data: { jiraStatus: subStatus, taskStatus } });
      }
    } catch (error) {
      pass?.item('failed', { msg: `Sub-task ${reference.key} failed`, data: { error: traceError(error) }, level: 'WARN' });
      itemFailure(db, failures, error, 'SYNC_SUBTASK', syncLinkId, reference.key);
    }
  }
  pass?.end();
  throwSideEffectFailures(failures);
}

export async function syncFreshTasksToJira(
  db: AppDatabase,
  freshTicketId: number,
  jiraParentKey: string,
  syncLinkId: string,
  integration: IntegrationRule,
  jiraClient: JiraClient,
  freshClient: FreshClient,
  triggerSource: SyncLog['triggerSource'] = 'POLLING'
): Promise<void> {
  const offReason = freshTasksOffReason(integration);
  if (offReason !== null) {
    currentTrace()?.info(`Freshservice tasks → Jira sub-tasks: not synced, ${offReason}`);
    return;
  }
  const tasks = await freshClient.getTasks(freshTicketId);
  const failures: unknown[] = [];
  const pass = tracePass('Freshservice tasks → Jira sub-tasks');
  for (const task of tasks) {
    try {
      const existing = db.getSyncedTaskByFreshId(freshTicketId, task.id, syncLinkId);
      if (existing) completeEffect(db, 'TASK_FRESH_TO_JIRA', integration.id, syncLinkId, task.id);
      if (existing) {
        const updated = await updateJiraTaskFromFresh(db, existing, task, jiraClient);
        if (updated === 'jira') pass?.item('updated', { msg: `Task #${task.id} synced to Jira sub-task ${existing.jiraSubtaskKey}`, data: { taskStatus: task.status } });
        else if (updated === 'baseline') pass?.item('baseline moved', { msg: `Task #${task.id}: Jira sub-task ${existing.jiraSubtaskKey} already matches; only the stored baseline moved`, data: { taskStatus: task.status } });
        else pass?.item('unchanged');
      }
      if (!existing) {
        if (hasPendingSideEffectMarker(db, String(task.description || ''), integration.id, syncLinkId)) {
          pass?.item('skipped (pending side-effect marker)', { msg: `Task #${task.id} skipped: a side-effect marker is still pending, recovery decides first` });
          continue;
        }
        const subtaskType = integration.subtaskSync?.jiraSubtaskTypeName || 'Sub-task';
        const identity = effectIdentity('TASK_FRESH_TO_JIRA', integration.id, syncLinkId, task.id);
        identity.sourceSnapshot = { title: task.title, status: String(task.status) };
        const createdSub = await deliverSideEffect({ db, identity,
          find: async () => {
            const parent = await jiraClient.getIssue(jiraParentKey);
            if (!Array.isArray(parent.fields?.subtasks)) throw new Error('Invalid Jira subtask recovery listing');
            const matches: any[] = [];
            for (const sub of parent.fields.subtasks) {
              const candidate = await jiraClient.getIssue(sub.key);
              if (adfToText(candidate.fields?.description).includes(identity.marker)) matches.push(candidate);
            }
            return matches;
          },
          create: () => jiraClient.createIssue({
            projectKey: integration.jiraProjectKey, issueType: subtaskType, parentKey: jiraParentKey,
            summary: task.title || 'Task from Freshworks', description: identity.marker
          }), valid: sub => Boolean(sub?.key)
        });

        const attempted = db.getSideEffectIntent(sideEffectKey(identity))!.sourceSnapshot;
        const syncedTask: SyncedTask = {
          id: crypto.randomUUID(),
          syncLinkId,
          jiraSubtaskKey: createdSub.key,
          freshTaskId: task.id,
          freshTicketId,
          status: attempted.status,
          lastSyncedAt: new Date().toISOString(),
          metadata: {
            origin: 'FRESH',
            jiraSnapshot: { title: attempted.title || 'Task from Freshworks' },
            freshSnapshot: attempted
          }
        };
        db.saveSyncedTask(syncedTask);
        completeEffect(db, 'TASK_FRESH_TO_JIRA', integration.id, syncLinkId, task.id);
        // Workflow defaults may differ from the source task. Record the actual
        // Jira state so its next poll cannot echo those defaults back to Fresh.
        const createdIssue = await jiraClient.getIssue(createdSub.key);
        syncedTask.metadata!.jiraSnapshot = {
          title: createdIssue.fields?.summary || task.title || 'Task from Freshworks',
          status: createdIssue.fields?.status?.name?.toLowerCase()
        };
        db.saveSyncedTask(syncedTask);

        db.addLog({
          id: crypto.randomUUID(),
          integrationId: integration.id,
          jiraKey: createdSub.key,
          freshId: freshTicketId,
          triggerSource,
          action: 'SYNC_SUBTASK',
          status: 'SUCCESS',
          message: `Created Jira subtask ${createdSub.key} for Freshworks task #${task.id}`
        });
        pass?.item('created', { msg: `Created Jira sub-task ${createdSub.key} for Freshworks task #${task.id}`, data: { taskStatus: task.status } });
      }
    } catch (error) {
      pass?.item('failed', { msg: `Task #${task.id} failed`, data: { error: traceError(error) }, level: 'WARN' });
      itemFailure(db, failures, error, 'SYNC_SUBTASK', syncLinkId, task.id);
    }
  }
  pass?.end();
  throwSideEffectFailures(failures);
}

/** Acknowledge each field only after delivery, so partial failures remain retryable. */
/**
 * Mirrors a Freshworks task's title and status to its Jira sub-task. Returns what it did, for the trace's pass:
 * `jira` when it wrote to Jira, `baseline` when only the stored baselines moved (a first run, Blocked, a title Jira
 * already has), `unchanged` when nothing moved. Callers that need no detail ignore it.
 */
export async function updateJiraTaskFromFresh(
  db: AppDatabase,
  existing: SyncedTask, task: any, jiraClient: JiraClient
): Promise<'jira' | 'baseline' | 'unchanged'> {
  let outcome: 'jira' | 'baseline' | 'unchanged' = 'unchanged';
  if (!existing.metadata?.freshSnapshot) {
    const issue = await jiraClient.getIssue(existing.jiraSubtaskKey);
    existing.metadata = {
      ...existing.metadata,
      jiraSnapshot: { title: issue.fields?.summary || '', status: issue.fields?.status?.name?.toLowerCase() },
      freshSnapshot: { title: task.title, status: String(task.status) }
    };
    existing.status = String(task.status);
    db.saveSyncedTask(existing);
    return 'baseline';
  }

  const baseline = existing.metadata.freshSnapshot;
  const jiraBaseline = existing.metadata.jiraSnapshot;
  if (task.title !== baseline.title) {
    const prefix = `[${existing.jiraSubtaskKey}] `;
    const title = existing.metadata.origin !== 'FRESH' && task.title?.startsWith(prefix)
      ? task.title.slice(prefix.length) : task.title || 'Task from Freshworks';
    if (title !== jiraBaseline?.title) { await jiraClient.updateIssue(existing.jiraSubtaskKey, { summary: title }); outcome = 'jira'; }
    else outcome = 'baseline';
    existing.metadata.jiraSnapshot = { ...existing.metadata.jiraSnapshot, title };
    baseline.title = task.title;
    existing.lastSyncedAt = new Date().toISOString();
    db.saveSyncedTask(existing);
  }
  if (String(task.status) !== baseline.status) {
    // Ticket status mappings use different IDs; tasks use Open/In Progress/Completed. Blocked (4) has no Jira
    // counterpart: the sub-task keeps its status and only the Freshworks baseline moves, so a later change is seen.
    const status = ({ 1: 'To Do', 2: 'In Progress', 3: 'Done' } as Record<number, string>)[Number(task.status)];
    currentTrace()?.debug(`Freshworks task status ${task.status} → ${status ? `Jira status "${status}"` : Number(task.status) === 4 ? 'none (Blocked has no Jira counterpart; only the baseline moves)' : 'unsupported'}`, { taskStatus: task.status, jiraStatus: status });
    if (!status && Number(task.status) !== 4) throw new Error(`Unsupported Freshworks task status ${task.status}`);
    if (status) {
      if (status.toLowerCase() !== existing.metadata.jiraSnapshot?.status) {
        await ensureJiraStatus(jiraClient, existing.jiraSubtaskKey, status);
        outcome = 'jira';
      }
      existing.metadata.jiraSnapshot = {
        title: existing.metadata.jiraSnapshot?.title || task.title || 'Task from Freshworks', status: status.toLowerCase()
      };
    }
    baseline.status = String(task.status);
    existing.status = String(task.status);
    existing.lastSyncedAt = new Date().toISOString();
    db.saveSyncedTask(existing);
    if (outcome === 'unchanged') outcome = 'baseline';
  }
  return outcome;
}

export async function createFreshTaskWithRecovery(db: AppDatabase, fresh: FreshClient, freshId: number, linkId: string, integration: IntegrationRule, jiraKey: string, title: string, status: number, jiraSnapshot: { title: string; status: string }): Promise<any> {
  const identity = effectIdentity('TASK_JIRA_TO_FRESH', integration.id, linkId, jiraKey);
  identity.sourceSnapshot = { jiraSnapshot, freshSnapshot: { title, status: String(status) } };
  const task = await deliverSideEffect({ db, identity,
    find: async () => (await fresh.getTasks(freshId)).filter(task => String(task.description || '').includes(identity.marker)),
    create: () => fresh.createTask(freshId, { title, status, description: identity.marker }),
    valid: task => Boolean(task?.id)
  });
  return { ...task, sourceSnapshot: db.getSideEffectIntent(sideEffectKey(identity))!.sourceSnapshot };
}
