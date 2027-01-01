import crypto from 'node:crypto';
import { DEFAULT_LINKED_SWEEP } from '../../db/database.js';
import type { CommentHeaderTemplates, IntegrationRule, LabelTagFilter, TitleTemplates } from '../../types/index.js';

/** Title templates without blank entries; undefined (unset) when none is left. */
function normalizeTitleTemplates(value: TitleTemplates | null): TitleTemplates | undefined {
  const freshSubject = value?.freshSubject?.trim() ? value.freshSubject : undefined;
  const jiraSummary = value?.jiraSummary?.trim() ? value.jiraSummary : undefined;
  if (!freshSubject && !jiraSummary) return undefined;
  return { ...(freshSubject ? { freshSubject } : {}), ...(jiraSummary ? { jiraSummary } : {}) };
}

/** Comment header templates without absent entries; undefined (the default headers) when none is left. */
function normalizeCommentHeaderTemplates(value: CommentHeaderTemplates | null): CommentHeaderTemplates | undefined {
  if (!value) return undefined;
  const { freshNote, jiraComment } = value;
  if (freshNote === undefined && jiraComment === undefined) return undefined;
  return { ...(freshNote !== undefined ? { freshNote } : {}), ...(jiraComment !== undefined ? { jiraComment } : {}) };
}

/** Rule settings that a request may remove with null (absent keeps the stored value). */
type NullableRuleSettings = { titleTemplates?: TitleTemplates | null; commentHeaderTemplates?: CommentHeaderTemplates | null; labelTagFilter?: LabelTagFilter | null;
  scheduleTimezone?: string | null; workingDays?: number[] | null; holidayDates?: string[] | null; slug?: string | null };

/** Applies POST /integrations defaults for absent optional fields, preserving values from an existing rule. */
export function buildIntegrationRule(body: Omit<Partial<IntegrationRule>, keyof NullableRuleSettings> & NullableRuleSettings & Pick<IntegrationRule, 'jiraProjectKey' | 'jiraIssueType'>,
  existing: IntegrationRule | null): IntegrationRule {
  // The defaults (MARK_MISSING, IGNORE) are stored as absent, so a rule saved before these settings records no change.
  const onRemoteDelete = body.onRemoteDelete ?? existing?.onRemoteDelete;
  const close = onRemoteDelete === 'CLOSE_COUNTERPART' ? body.remoteDeleteClose ?? existing?.remoteDeleteClose : undefined;
  const rule: IntegrationRule = {
    id: body.id || crypto.randomUUID(),
    name: body.name || `${body.jiraProjectKey} ⟷ Freshworks`,
    slug: body.slug !== undefined ? body.slug ?? undefined : existing?.slug,
    enabled: body.enabled !== undefined ? body.enabled : true,
    jiraProjectKey: body.jiraProjectKey,
    jiraIssueType: body.jiraIssueType,
    freshTicketType: body.freshTicketType || undefined,
    freshDepartmentId: body.freshDepartmentId,
    freshGroupId: body.freshGroupId,
    freshCompanyId: body.freshCompanyId,
    freshProductId: body.freshProductId,
    freshWorkspaceId: body.freshWorkspaceId,
    jiraConnectionId: body.jiraConnectionId !== undefined ? body.jiraConnectionId : existing?.jiraConnectionId ?? null,
    freshConnectionId: body.freshConnectionId !== undefined ? body.freshConnectionId : existing?.freshConnectionId ?? null,
    direction: body.direction || 'BIDIRECTIONAL',
    conflictResolution: body.conflictResolution || 'LAST_WINS',
    syncComments: body.syncComments !== undefined ? body.syncComments : true,
    syncAttachments: body.syncAttachments !== undefined ? body.syncAttachments : true,
    syncOnlyPublicAttachments: body.syncOnlyPublicAttachments !== undefined ? body.syncOnlyPublicAttachments : false,
    syncInternalNotes: body.syncInternalNotes !== undefined ? body.syncInternalNotes : true,
    syncInlineImages: body.syncInlineImages !== undefined ? body.syncInlineImages : true,
    pairingCommentEnabled: body.pairingCommentEnabled ?? existing?.pairingCommentEnabled ?? true,
    technicalSignaturesEnabled: body.technicalSignaturesEnabled ?? existing?.technicalSignaturesEnabled ?? true,
    jiraUnflaggedCommentVisibility: body.jiraUnflaggedCommentVisibility ?? existing?.jiraUnflaggedCommentVisibility ?? 'INTERNAL',
    freshResolveFields: body.freshResolveFields ?? existing?.freshResolveFields ?? [],
    freshBypassMandatoryOnResolve: body.freshBypassMandatoryOnResolve ?? existing?.freshBypassMandatoryOnResolve ?? false,
    jiraTransitionFields: body.jiraTransitionFields ?? existing?.jiraTransitionFields ?? [],
    jiraTransitionPaths: body.jiraTransitionPaths ?? existing?.jiraTransitionPaths ?? [],
    freshClosedStatuses: body.freshClosedStatuses ?? existing?.freshClosedStatuses ?? [],
    onRemoteDelete: onRemoteDelete === 'MARK_MISSING' ? undefined : onRemoteDelete,
    remoteDeleteClose: close && { ...close, addNote: close.addNote || undefined },
    onCommentDelete: (body.onCommentDelete ?? existing?.onCommentDelete) === 'MARK_DELETED' ? 'MARK_DELETED' : undefined,
    titleTemplates: body.titleTemplates !== undefined ? normalizeTitleTemplates(body.titleTemplates) : existing?.titleTemplates,
    commentHeaderTemplates: body.commentHeaderTemplates !== undefined ? normalizeCommentHeaderTemplates(body.commentHeaderTemplates) : existing?.commentHeaderTemplates,
    labelTagFilter: body.labelTagFilter !== undefined ? body.labelTagFilter ?? undefined : existing?.labelTagFilter,
    triggerFilters: body.triggerFilters ?? existing?.triggerFilters ?? { jiraFilters: [], freshFilters: [] },
    jiraCustomFieldForTicketId: body.jiraCustomFieldForTicketId || undefined,
    freshCustomFieldForIssueKey: body.freshCustomFieldForIssueKey || undefined,
    statusMappings: body.statusMappings || [
      { jiraStatus: 'To Do', freshStatus: 2, isCreationDefault: true },
      { jiraStatus: 'In Progress', freshStatus: 3 },
      { jiraStatus: 'Done', freshStatus: 4 }
    ],
    priorityMappings: body.priorityMappings || [
      { jiraPriority: 'Low', freshPriority: 1 },
      { jiraPriority: 'Medium', freshPriority: 2 },
      { jiraPriority: 'High', freshPriority: 3 },
      { jiraPriority: 'Highest', freshPriority: 4 }
    ],
    userSync: body.userSync || { autoMapByEmail: false, userMappings: [] },
    issueLinking: body.issueLinking || { syncRemoteLinks: true },
    subtaskSync: body.subtaskSync || { enabled: false, jiraSubtaskTypeName: 'Sub-task' },
    fieldMappings: body.fieldMappings || [
      { jiraField: 'summary', freshField: 'subject', direction: 'BIDIRECTIONAL' },
      { jiraField: 'description', freshField: 'description', direction: 'BIDIRECTIONAL' }
    ],
    filterJiraJql: body.filterJiraJql || undefined,
    workingOnWeekends: body.workingOnWeekends !== undefined ? body.workingOnWeekends : (existing?.workingOnWeekends !== undefined ? existing.workingOnWeekends : true),
    workingHoursFrom: body.workingHoursFrom !== undefined ? (body.workingHoursFrom || undefined) : existing?.workingHoursFrom,
    workingHoursTo: body.workingHoursTo !== undefined ? (body.workingHoursTo || undefined) : existing?.workingHoursTo,
    scheduleTimezone: body.scheduleTimezone !== undefined ? body.scheduleTimezone ?? undefined : existing?.scheduleTimezone,
    workingDays: body.workingDays !== undefined ? body.workingDays ?? undefined : existing?.workingDays,
    holidayDates: body.holidayDates !== undefined ? (body.holidayDates?.length ? body.holidayDates : undefined) : existing?.holidayDates,
    resyncChecks: body.resyncChecks !== undefined ? body.resyncChecks : (existing?.resyncChecks !== undefined ? existing.resyncChecks : false),
    pollingIntervalSeconds: body.pollingIntervalSeconds ?? existing?.pollingIntervalSeconds ?? 120,
    linkedSweep: { ...DEFAULT_LINKED_SWEEP, ...existing?.linkedSweep, ...body.linkedSweep },
    createdAt: existing?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  return rule;
}
