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

/** Jira sub-task and Freshworks child-task mirroring in both directions. */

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
  if (!parentKey) return false;

  const parentLink = db.getSyncLinkByJiraKey(jiraConnectionId, parentKey);
  if (!parentLink || (integrationId && integrationId !== parentLink.integrationId)) return false;

  const integration = db.getIntegration(parentLink.integrationId);
  if (!integration || !integration.enabled || integration.direction === 'FRESH_TO_JIRA' ||
      !integration.subtaskSync?.enabled || integration.subtaskSync.direction === 'FRESH_TO_JIRA') return false;
  stampRunRuleVersion(db, integration.id);

  if (triggerSource !== 'MANUAL' && triggerSource !== 'MIGRATION') {
    const schedule = isWithinSchedule(integration);
    if (!schedule.allowed && schedule.nextAvailable) throw new ScheduleDeferredError(schedule.reason || 'Outside schedule', schedule.nextAvailable);
  }

  const subtaskKey = subtaskIssue.key;
  const summary = subtaskIssue.fields?.summary || 'Subtask';
  const jiraStatus = subtaskIssue.fields?.status?.name?.toLowerCase() || '';

  const taskStatus = jiraTaskStatus(jiraStatus);

  try {
    const existing = db.getSyncedTaskByJiraKey(subtaskKey, jiraConnectionId);
    if (existing) completeEffect(db, 'TASK_JIRA_TO_FRESH', integration.id, parentLink.id, subtaskKey);

    if (!existing) {
      if (hasPendingSideEffectMarker(db, adfToText(subtaskIssue.fields?.description), integration.id, parentLink.id)) return false;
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
    } else {
      if (!await updateFreshTaskFromJira(db, existing, summary, jiraStatus, taskStatus, freshClient)) return true;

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
  if (!integration.subtaskSync?.enabled || integration.subtaskSync.direction === 'FRESH_TO_JIRA') return;
  const subtasks = parentIssue.fields?.subtasks || [];
  const failures: unknown[] = [];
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
        await updateFreshTaskFromJira(db, existing, sub.fields?.summary || 'Subtask',
          status, jiraTaskStatus(status), freshClient);
      }
      if (!existing) {
        const description = sub.fields?.description;
        if (hasPendingSideEffectMarker(db, adfToText(description), integration.id, syncLinkId)) continue;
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

      }
    } catch (error) { itemFailure(db, failures, error, 'SYNC_SUBTASK', syncLinkId, reference.key); }
  }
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
  if (!integration.subtaskSync?.enabled || integration.subtaskSync.direction === 'JIRA_TO_FRESH') return;
  const tasks = await freshClient.getTasks(freshTicketId);
  const failures: unknown[] = [];
  for (const task of tasks) {
    try {
      const existing = db.getSyncedTaskByFreshId(freshTicketId, task.id, syncLinkId);
      if (existing) completeEffect(db, 'TASK_FRESH_TO_JIRA', integration.id, syncLinkId, task.id);
      if (existing) {
        await updateJiraTaskFromFresh(db, existing, task, jiraClient);
      }
      if (!existing) {
        if (hasPendingSideEffectMarker(db, String(task.description || ''), integration.id, syncLinkId)) continue;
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

      }
    } catch (error) { itemFailure(db, failures, error, 'SYNC_SUBTASK', syncLinkId, task.id); }
  }
  throwSideEffectFailures(failures);
}

/** Acknowledge each field only after delivery, so partial failures remain retryable. */
export async function updateJiraTaskFromFresh(
  db: AppDatabase,
  existing: SyncedTask, task: any, jiraClient: JiraClient
): Promise<void> {
  if (!existing.metadata?.freshSnapshot) {
    const issue = await jiraClient.getIssue(existing.jiraSubtaskKey);
    existing.metadata = {
      ...existing.metadata,
      jiraSnapshot: { title: issue.fields?.summary || '', status: issue.fields?.status?.name?.toLowerCase() },
      freshSnapshot: { title: task.title, status: String(task.status) }
    };
    existing.status = String(task.status);
    db.saveSyncedTask(existing);
    return;
  }

  const baseline = existing.metadata.freshSnapshot;
  const jiraBaseline = existing.metadata.jiraSnapshot;
  if (task.title !== baseline.title) {
    const prefix = `[${existing.jiraSubtaskKey}] `;
    const title = existing.metadata.origin !== 'FRESH' && task.title?.startsWith(prefix)
      ? task.title.slice(prefix.length) : task.title || 'Task from Freshworks';
    if (title !== jiraBaseline?.title) await jiraClient.updateIssue(existing.jiraSubtaskKey, { summary: title });
    existing.metadata.jiraSnapshot = { ...existing.metadata.jiraSnapshot, title };
    baseline.title = task.title;
    existing.lastSyncedAt = new Date().toISOString();
    db.saveSyncedTask(existing);
  }
  if (String(task.status) !== baseline.status) {
    // Ticket status mappings use different IDs; tasks use Open/In Progress/Completed. Blocked (4) has no Jira
    // counterpart: the sub-task keeps its status and only the Freshworks baseline moves, so a later change is seen.
    const status = ({ 1: 'To Do', 2: 'In Progress', 3: 'Done' } as Record<number, string>)[Number(task.status)];
    if (!status && Number(task.status) !== 4) throw new Error(`Unsupported Freshworks task status ${task.status}`);
    if (status) {
      if (status.toLowerCase() !== existing.metadata.jiraSnapshot?.status) {
        await ensureJiraStatus(jiraClient, existing.jiraSubtaskKey, status);
      }
      existing.metadata.jiraSnapshot = {
        title: existing.metadata.jiraSnapshot?.title || task.title || 'Task from Freshworks', status: status.toLowerCase()
      };
    }
    baseline.status = String(task.status);
    existing.status = String(task.status);
    existing.lastSyncedAt = new Date().toISOString();
    db.saveSyncedTask(existing);
  }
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
