import { isIP } from 'node:net';
import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { z } from 'zod';
import {
  formatClearSessionCookie,
  formatSessionCookie,
  generateSessionToken,
  hashSessionToken,
  hasValidRequestSession,
  isHttpsRequest,
  isInsecureLocalMode,
  managementTokenDigest,
  readSessionCookie,
  safeTokenEqual,
  sessionTtlMs,
  verifySameOrigin
} from '../services/http/sessionAuth.js';
import { AppDatabase, ConnectionUnreadableError, type LogRunFilters, DEFAULT_LINKED_SWEEP, LegacyLinkConflictError, QUEUE_PRIORITY, QUEUE_TIERS, RuleFolderNameTakenError, RuleFolderNotFoundError, connectionSiteKey, connectionTargetKey } from '../db/database.js';
import type { UnreadableConnection, RevisionContext, RecordedRevision } from '../db/database.js';
import { adminActor, auditDetails, registerAdminAudit, type AuditIdentity } from '../services/http/adminAudit.js';
import { diffRuleSnapshots, type RuleSnapshot } from '../services/config/ruleRevisions.js';
import { MAX_RULE_TAGS, folderNameProblem, normalizeFolderName, normalizeRuleTag, normalizeRuleTags, organizationChanges, ruleTagProblem,
  type NamedRuleOrganization } from '../services/config/ruleOrganization.js';
import { logRetention, traceRetention, tracePurgeConfig } from '../db/retention.js';
import type { TraceListFilters, TraceStore } from '../db/traceStore.js';
import { maintenanceHoldOf, maintenanceRefusal, maintenanceState, maintenanceWindows, readMaintenance, setMaintenancePaused } from '../db/maintenance.js';
import { MaintenanceWindowError, createMaintenanceWindow, endMaintenanceWindow, previewMaintenanceWindow, updateMaintenanceWindow } from '../services/maintenance/maintenanceWindowService.js';
import { BackupService, BackupInProgressError } from '../db/backup.js';
import fs from 'node:fs';
import path from 'node:path';
import { ASSIGNABLE_USERS_PAGE, JiraClient } from '../services/jira/jiraClient.js';
import { FreshClient, assertFreshRuleOptionsSupported, assertFreshTicketTypeCanCreate } from '../services/freshservice/freshClient.js';
import { isKnownProviderValidationError, MigrationEngine, MigrationError } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';
import { SyncEngine } from '../services/sync/syncEngine.js';
import { CreationIntentService, CreationIntentResolutionError } from '../services/sync/creationIntentService.js';
import { ManualLinkError, ManualLinkService } from '../services/sync/manualLinkService.js';
import { bulkLinkPairs, PAIRS_PER_REQUEST, type PairRequest } from '../services/sync/bulkLink.js';
import { exportMigrationItems } from '../services/migration/migrationExport.js';
import { importExternalConfig, externalConfigWarnings } from '../services/migration/externalConfigImporter.js';
import { duplicateSlug, exportIntegrations, parseIntegrationExport, type ExportedIntegration } from '../services/migration/integrationTransfer.js';
import { RULE_TEMPLATES } from '../services/setup/ruleTemplates.js';
import { allowedValueLabels, freshFieldOptions, freshProductChoices, isFreshCustom, freshStatusChoices, suggestFieldMappings, suggestPriorityMappings, suggestStatusMappings } from '../services/setup/autoMapping.js';
import { classifySyncError, ERROR_CATEGORIES } from '../services/queue/errorClassifier.js';
import { linkState } from '../services/sync/linkSnapshots.js';
import { connectionReader, linkRow, linkSideState } from '../services/sync/linkRow.js';
import { recordRefResolver } from '../services/sync/logRunUrls.js';
import { exportLogs } from '../services/http/logExport.js';
import { exportTraces, integrationNamer, renderTraceFile } from '../services/trace/traceExport.js';
import type { TraceRecordContextDeps } from '../services/trace/traceRecordContext.js';
import { appVersion } from '../services/health/appVersion.js';
import { PreviewTargetMissingError, previewRule } from '../services/sync/rulePreview.js';
import { listPreviewRecords, previewRecords, PreviewPausedError, type BulkRecordsRequest } from '../services/sync/bulkPreview.js';
import { checkRouting, RoutingCheckError } from '../services/sync/routingCheck.js';
import { ConnectionDiagnosticsError, diagnoseConnection, type ConnectionDiagnosticsInput } from '../services/health/connectionDiagnostics.js';
import { MetadataCheckError, MetadataCheckService } from '../services/health/metadataCheckService.js';
import { conditionRefusal, mappingCondition } from '../services/sync/fieldMapping.js';
import { templatePlaceholders } from '../services/sync/textTemplate.js';
import { buildHealthReport } from '../services/health/healthReport.js';
import { inboxDetails, inboxDetailsWithJobGroups, inboxJobGroupPage, inboxSummary, type InboxErrorHandler } from '../services/health/inbox.js';
import { redactError, redactMarkers, serializeErrorSafely } from '../services/http/logSafety.js';
import { SiteRateLimitedError } from '../services/http/metadataList.js';
import { METRICS_CONTENT_TYPE, renderMetrics } from '../services/health/metrics.js';
import { applyRateLimit, rateLimitedConnections, type RateLimitPause } from '../services/queue/rateLimitPause.js';
import type { QueueWorker } from '../services/queue/queueWorker.js';
import { explainWait, queueWaitContext, queueWaitSql } from '../services/queue/pendingWait.js';
import type { PollingService } from '../services/polling/pollingService.js';
import type { IntegrationClients } from '../services/sync/handlerContext.js';
import { isWithinSchedule, isValidTimeZone, isValidDateKey, canonicalTimeZoneCase, MAX_HOLIDAY_DATES } from '../services/sync/scheduleHelper.js';
import { IntegrationRule, Connection, JiraConfig, FreshConfig, NotificationConfig, AlertNotification, type LinkDetails,
  type TitleTemplates, type CommentHeaderTemplates, type LabelTagFilter, type JiraCreateMetaResult,
  type JqlTestResult, type RulePreviewResult, type AdminAuthMode, type IntegrationRevision, type IntegrationRevisionsPage, type MigrationItemsPage,
  type AdminAuditPage, type IntegrationApplyItem, type IntegrationApplyResponse, type QueueListJob, type RuleOrganization,
  type ExportedRuleOrganization, type IntegrationListResponse, type ConnectionDependencies,
  type MaintenanceHold, type MaintenanceWindow, type MaintenanceWindowRequest, type MaintenanceWindowsResponse } from '../types/index.js';

/** Failed-authentication limiter: at most this many failures per client IP per window. */
const AUTH_FAILURE_LIMIT = 20;
const AUTH_FAILURE_WINDOW_MS = 5 * 60_000;
const AUTH_FAILURE_MAX_ENTRIES = 1000;
/** Refusal of a save that would enable a rule while a link reconcile of it is RUNNING or CANCELLING (JFSHD-134, JFSHD-152). */
const RECONCILE_RUNNING_ERROR = 'A link reconcile is running or being cancelled for this rule; wait for it to stop (cancel it if it is running) before enabling the rule';
const slugTakenError = (slug: string, holderName: string) => `The slug "${slug}" is already used by the integration rule "${holderName}"`;
const duplicateSlugError = (duplicate: { slug: string; first: number; second: number }) =>
  `Integrations #${duplicate.first} and #${duplicate.second} have the same slug "${duplicate.slug}"`;

/** A rule of a declarative apply that its save refused inside the transaction (which this rolls back). */
class ApplyRefusedError extends Error {
  constructor(readonly slug: string, message: string) { super(message); }
}

const directionSchema = z.enum(['BIDIRECTIONAL', 'JIRA_TO_FRESH', 'FRESH_TO_JIRA']);
const text = z.string().trim().min(1);
const optionalText = z.preprocess(value => value === null ? undefined : value, z.string().trim().optional());
const positiveId = z.union([z.number(), z.string().regex(/^\d+$/)]).transform(Number).pipe(z.number().int().positive());
const optionalId = z.preprocess(value => value === null || value === '' ? undefined : value, positiveId.optional());
const numericCode = z.union([z.number().int().positive(), z.string().regex(/^\d+$/).refine(value => Number(value) > 0)]);
const filterOperator = z.enum(['CONTAINS', 'NOT_CONTAINS', 'EQUALS', 'NOT_EQUALS', 'STARTS_WITH', 'IN', 'IS_EMPTY', 'IS_NOT_EMPTY']);
const filterSchema = z.object({ field: text, operator: filterOperator, value: z.string() });
const filterMatch = z.enum(['ALL', 'ANY']);
// Groups nest at most two levels deep (a group may hold conditions and one more level of groups).
const filterGroupLeaf = z.object({ match: filterMatch, conditions: z.array(filterSchema).min(1) });
const filterGroup = z.object({ match: filterMatch, conditions: z.array(z.union([filterSchema, filterGroupLeaf])).min(1) });
const filterNode = z.union([filterSchema, filterGroup]);
const filterScopeSchema = z.union([
  z.array(filterNode),
  z.object({
    all: z.array(filterNode).optional(),
    newItems: z.array(filterNode).optional(),
    synced: z.array(filterNode).optional()
  })
]);
const RESERVED_RESOLVE_FIELDS = ['status', 'subject', 'title', 'description'];
const freshResolveFieldSchema = z.object({
  field: text.refine(value => !RESERVED_RESOLVE_FIELDS.includes(value.toLowerCase()), 'status, subject, title and description are managed by the sync engine'),
  value: z.string().refine(value => value.trim().length > 0, 'Value must not be blank')
});
const statusName = text.pipe(z.string().max(255));
const RESERVED_TRANSITION_FIELDS = ['status', 'summary', 'description', 'issuetype', 'project', 'comment'];
const jiraTransitionFieldSchema = z.object({
  jiraStatus: statusName,
  field: text.pipe(z.string().max(255).regex(/^[A-Za-z0-9_.-]+$/, 'Use a Jira field id such as resolution or customfield_10010'))
    .refine(value => !RESERVED_TRANSITION_FIELDS.includes(value.toLowerCase()), 'status, summary, description, issuetype, project and comment are managed by the sync engine'),
  value: z.string().max(2000).refine(value => value.trim().length > 0, 'Value must not be blank')
});
const jiraTransitionFieldsSchema = z.array(jiraTransitionFieldSchema).max(20).superRefine((rows, ctx) => {
  const seen = new Set<string>();
  rows.forEach((row, index) => {
    const key = row.jiraStatus.toLowerCase() + '\u0000' + row.field.toLowerCase();
    if (seen.has(key)) ctx.addIssue({ code: 'custom', path: [index, 'field'], message: 'Each field may be set once per Jira status' });
    seen.add(key);
  });
});
const jiraTransitionPathSchema = z.object({ jiraStatus: statusName, via: z.array(statusName).min(1).max(2) })
  .superRefine((row, ctx) => {
    const names = [row.jiraStatus, ...row.via].map(name => name.toLowerCase());
    if (new Set(names).size !== names.length) ctx.addIssue({ code: 'custom', path: ['via'], message: 'Intermediate statuses must differ from each other and from the target status' });
  });
const jiraTransitionPathsSchema = z.array(jiraTransitionPathSchema).max(20).superRefine((rows, ctx) => {
  const seen = new Set<string>();
  rows.forEach((row, index) => {
    const key = row.jiraStatus.toLowerCase();
    if (seen.has(key)) ctx.addIssue({ code: 'custom', path: [index, 'jiraStatus'], message: 'Each Jira status may have one path' });
    seen.add(key);
  });
});
// Codes 2-5 are the Freshworks defaults (4 and 5 always count as closed); custom statuses start at 6.
const freshClosedStatusesSchema = z.array(z.union([z.number(), z.string().regex(/^\d+$/)]).transform(Number).pipe(z.number().int().min(6).max(2147483647)))
  .max(50).transform(codes => [...new Set(codes)].sort((a, b) => a - b));
/** Adds an issue for each placeholder of `value` not in `allowed`, and for "[###" (the sync's own marker prefix). */
function checkTemplateText(value: string, field: string, allowed: string[], ctx: z.RefinementCtx): void {
  const unknown = templatePlaceholders(value).filter(name => !allowed.includes(name));
  if (unknown.length) ctx.addIssue({ code: 'custom', message: `${field} may only use ${allowed.map(name => `{{${name}}}`).join(', ')}; unknown {{${unknown[0]}}}` });
  if (value.includes('[###')) ctx.addIssue({ code: 'custom', message: `${field} must not contain "[###"` });
}
/** A create-only title template: `{{titleKey}}` exactly once, optionally `{{idKey}}`; blank means unset. */
const titleTemplate = (field: string, titleKey: string, idKey: string) => z.preprocess(
  value => typeof value === 'string' && value.trim() === '' ? undefined : value,
  z.string().max(255, `${field} must be at most 255 characters`).superRefine((value, ctx) => {
    checkTemplateText(value, field, [titleKey, idKey], ctx);
    if (/[\r\n]/.test(value)) ctx.addIssue({ code: 'custom', message: `${field} must be a single line` });
    if (templatePlaceholders(value).filter(name => name === titleKey).length !== 1) {
      ctx.addIssue({ code: 'custom', message: `${field} must contain {{${titleKey}}} exactly once` });
    }
  }).optional());
/** A comment header template, or false for no header. */
const COMMENT_HEADER_PLACEHOLDERS = ['author', 'timestamp', 'jiraKey', 'freshId'];
const commentHeaderTemplate = (field: string) => z.union([z.literal(false), z.string()
  .refine(value => value.trim().length > 0, `${field} must not be blank; use false for no header`)
  .refine(value => value.length <= 200, `${field} must be at most 200 characters`)
  .refine(value => !/[\r\n]/.test(value), `${field} must be a single line`)
  .superRefine((value, ctx) => checkTemplateText(value, field, COMMENT_HEADER_PLACEHOLDERS, ctx))]).optional();
// null explicitly removes the setting; absent keeps the stored one.
const titleTemplatesSchema = z.object({
  freshSubject: titleTemplate('titleTemplates.freshSubject', 'summary', 'jiraKey'),
  jiraSummary: titleTemplate('titleTemplates.jiraSummary', 'subject', 'freshId')
}).strict().nullable().optional();
const commentHeaderTemplatesSchema = z.object({
  freshNote: commentHeaderTemplate('commentHeaderTemplates.freshNote'),
  jiraComment: commentHeaderTemplate('commentHeaderTemplates.jiraComment')
}).strict().nullable().optional();
const labelTagFilterSchema = z.object({
  mode: z.enum(['ALLOW', 'DENY']),
  patterns: z.array(z.string().trim().min(1, 'labelTagFilter patterns must not be blank').max(100, 'labelTagFilter patterns must be at most 100 characters'))
    .min(1, 'labelTagFilter needs at least one pattern').max(50, 'labelTagFilter takes at most 50 patterns')
}).strict().nullable().optional();
// Operating schedule (JFSHD-112). null (or an empty string for the time zone) removes the setting; absent keeps the stored one.
const timeZoneSchema = (name: string) => z.preprocess(value => value === '' ? null : value, z.string().trim()
  .refine(isValidTimeZone, `${name} must be an IANA time zone name such as Europe/Kyiv or UTC`).transform(canonicalTimeZoneCase).nullable().optional());
const scheduleTimezoneSchema = timeZoneSchema('scheduleTimezone');
const workingDaysSchema = z.array(z.number().int().min(0, 'workingDays takes 0 (Sunday) to 6 (Saturday)').max(6, 'workingDays takes 0 (Sunday) to 6 (Saturday)'))
  .min(1, 'workingDays needs at least one day').transform(days => [...new Set(days)].sort((a, b) => a - b)).nullable().optional();
const holidayDatesSchema = z.array(z.string().trim().refine(isValidDateKey, 'holidayDates takes calendar dates written YYYY-MM-DD'))
  .max(MAX_HOLIDAY_DATES, `holidayDates takes at most ${MAX_HOLIDAY_DATES} dates`).transform(dates => [...new Set(dates)].sort()).nullable().optional();
/** When a field mapping applies (JFSHD-95). Strict: a misspelt key would drop the condition and sync the field for every record. */
const mappingConditionSchema = z.object({ jiraFilters: z.array(filterNode).optional(), freshFilters: z.array(filterNode).optional() }).strict().optional();
/** Refuses a condition that nothing would check, and one on the title or the description. */
const checkMappingCondition = (mapping: IntegrationRule['fieldMappings'][number], ctx: z.RefinementCtx) => {
  for (const [direction, key, way] of [['JIRA_TO_FRESH', 'jiraFilters', 'Jira to Freshworks'], ['FRESH_TO_JIRA', 'freshFilters', 'Freshworks to Jira']] as const) {
    if (!mappingCondition(mapping, direction).length) continue;
    const refusal = conditionRefusal(mapping, direction);
    if (refusal) ctx.addIssue({ code: 'custom', path: ['condition', key], message: refusal === 'DIRECTION'
      ? `A condition on ${key} is never checked: this field mapping does not sync ${way}`
      : 'A field mapping into the title or the description takes no condition' });
  }
};
// null (or an empty string) explicitly unassigns a connection; absent keeps the stored one.
const connectionRef = z.preprocess(value => value === '' ? null : value, z.string().trim().min(1).nullable().optional());
/** A rule's config slug (JFSHD-165): what a declarative apply matches a rule of its file by. */
const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const SLUG_MESSAGE = 'slug takes 1 to 64 lowercase letters, digits and hyphens, and starts and ends with a letter or digit';
const slugText = z.string().trim().regex(SLUG_PATTERN, SLUG_MESSAGE);
// null (or a blank string) removes the slug; absent keeps the stored one.
const slugSchema = z.preprocess(value => typeof value === 'string' && value.trim() === '' ? null : value, slugText.nullable().optional());
// Sweeps run on polling cycles, so an interval below the polling interval means every cycle. Up to seven days.
const sweepIntervalMinutes = z.number().int().min(1).max(10080);
const integrationSchema = z.object({
  id: text.optional(), name: optionalText, slug: slugSchema, enabled: z.boolean().optional(),
  jiraConnectionId: connectionRef, freshConnectionId: connectionRef,
  workingOnWeekends: z.boolean().optional(),
  workingHoursFrom: optionalText,
  workingHoursTo: optionalText,
  scheduleTimezone: scheduleTimezoneSchema, workingDays: workingDaysSchema, holidayDates: holidayDatesSchema,
  resyncChecks: z.boolean().optional(),
  pollingIntervalSeconds: z.number().int().min(30).max(86400).optional(),
  linkedSweep: z.object({
    activeEnabled: z.boolean().optional(), activeIntervalMinutes: sweepIntervalMinutes.optional(),
    closedEnabled: z.boolean().optional(), closedIntervalMinutes: sweepIntervalMinutes.optional()
  }).strict().optional(),
  jiraProjectKey: text, jiraIssueType: text,
  freshTicketType: optionalText, freshDepartmentId: optionalId, freshGroupId: optionalId, freshCompanyId: optionalId, freshProductId: optionalId, freshWorkspaceId: optionalId,
  direction: directionSchema.optional(), conflictResolution: z.enum(['LAST_WINS', 'JIRA_WINS', 'FRESH_WINS']).optional(),
  syncComments: z.boolean().optional(), syncAttachments: z.boolean().optional(), syncOnlyPublicAttachments: z.boolean().optional(),
  syncInternalNotes: z.boolean().optional(), syncInlineImages: z.boolean().optional(), pairingCommentEnabled: z.boolean().optional(), technicalSignaturesEnabled: z.boolean().optional(), jiraUnflaggedCommentVisibility: z.enum(['INTERNAL', 'PUBLIC']).optional(),
  onRemoteDelete: z.enum(['MARK_MISSING', 'ADD_INTERNAL_NOTE', 'CLOSE_COUNTERPART']).optional(), onCommentDelete: z.enum(['IGNORE', 'MARK_DELETED']).optional(),
  remoteDeleteClose: z.object({ jiraStatus: statusName.optional(), freshStatus: positiveId.optional(), addNote: z.boolean().optional() }).optional(),
  jiraCustomFieldForTicketId: optionalText, freshCustomFieldForIssueKey: optionalText,
  freshResolveFields: z.array(freshResolveFieldSchema).max(20).optional(), freshBypassMandatoryOnResolve: z.boolean().optional(),
  jiraTransitionFields: jiraTransitionFieldsSchema.optional(), jiraTransitionPaths: jiraTransitionPathsSchema.optional(),
  freshClosedStatuses: freshClosedStatusesSchema.optional(),
  titleTemplates: titleTemplatesSchema, commentHeaderTemplates: commentHeaderTemplatesSchema, labelTagFilter: labelTagFilterSchema,
  statusMappings: z.array(z.object({ jiraStatus: text, freshStatus: numericCode, direction: directionSchema.optional(), isCreationDefault: z.boolean().optional() })).optional(),
  priorityMappings: z.array(z.object({ jiraPriority: text, freshPriority: numericCode, direction: directionSchema.optional() })).optional(),
  userSync: z.object({ autoMapByEmail: z.boolean(), userMappings: z.array(z.object({ jiraAccountId: text, jiraEmail: optionalText, jiraDisplayName: optionalText, freshUserId: positiveId, freshEmail: optionalText, freshName: optionalText })), fallbackJiraAccountId: optionalText, fallbackFreshUserId: positiveId.optional() }).optional(),
  issueLinking: z.object({ syncRemoteLinks: z.boolean(), jiraCustomFieldForFreshLink: optionalText, freshCustomFieldForJiraLink: optionalText }).optional(),
  subtaskSync: z.object({ enabled: z.boolean(), jiraSubtaskTypeName: optionalText, direction: directionSchema.optional() }).optional(),
  fieldMappings: z.array(z.object({ id: optionalText, jiraField: text, freshField: text, direction: directionSchema, valueMapping: z.array(z.object({ from: z.string(), to: z.string() })).optional(), defaultValueOnCreate: optionalText, syncOnCreate: z.boolean().optional(), syncOnUpdate: z.boolean().optional(), emptyFallback: optionalText,
    condition: mappingConditionSchema }).superRefine(checkMappingCondition)).optional(),
  triggerFilters: z.object({ jiraFilters: filterScopeSchema.optional(), freshFilters: filterScopeSchema.optional() }).optional(),
  filterJiraJql: optionalText, createdAt: optionalText, updatedAt: optionalText
});
/** Optional note of a rule save or rollback, stored on the revision only (never on the rule); blank means none. */
const changeNoteSchema = z.preprocess(value => value === null || (typeof value === 'string' && value.trim() === '') ? undefined : value,
  z.string().trim().max(500, 'changeNote must be at most 500 characters').optional());
/** Adds the problem a check reports (null when none) as the value's issue. */
const problemOf = (check: (value: string) => string | null) => (value: string, ctx: z.RefinementCtx) => {
  const problem = check(value);
  if (problem) ctx.addIssue({ code: 'custom', message: problem });
};
/** A folder name of the Sync rules page (JFSHD-179), normalized: trimmed, runs of white space as one space, case kept. */
const folderNameSchema = z.preprocess(value => typeof value === 'string' ? normalizeFolderName(value) : value,
  z.string().superRefine(problemOf(folderNameProblem)));
/** A rule's tags (JFSHD-179): each normalized (lower case), then each once and sorted; at most MAX_RULE_TAGS. */
const ruleTagsSchema = z.array(z.preprocess(value => typeof value === 'string' ? normalizeRuleTag(value) : value,
  z.string().superRefine(problemOf(ruleTagProblem))))
  .transform(normalizeRuleTags)
  .refine(tags => tags.length <= MAX_RULE_TAGS, `A rule takes at most ${MAX_RULE_TAGS} tags`);
/** A rule's folder and tags as POST /integrations and PUT /integrations/:id/organization take them: both are replaced. */
const ruleOrganizationSchema = z.object({ folderId: z.string().trim().min(1).nullable(), tags: ruleTagsSchema }).strict();
/**
 * A rule's folder (by name) and tags in an export file. A missing or blank folder is none, missing tags are none; a file
 * without `organization` at all is handled by the caller (import: none; apply: keeps the stored folder and tags).
 */
const exportedOrganizationSchema = z.object({
  folder: z.preprocess(value => typeof value === 'string' && value.trim() === '' ? null : value, folderNameSchema.nullable().optional()),
  tags: ruleTagsSchema.optional()
}).transform((value): ExportedRuleOrganization => ({ folder: value.folder ?? null, tags: value.tags ?? [] }));
/** One rule of an import file: the POST /integrations schema with the rule's folder and tags. */
const importItemSchema = integrationSchema.extend({ organization: exportedOrganizationSchema.optional() });
const httpUrl = z.string().trim().url().refine(value => /^https?:\/\//i.test(value), 'HTTP(S) URL required');

/**
 * Saved provider and webhook targets receive credentials, so by default only the vendors' cloud
 * hosts over HTTPS are accepted. ALLOW_CUSTOM_PROVIDER_HOSTS=true opts in to self-hosted targets.
 */
const customHostsAllowed = () => process.env.ALLOW_CUSTOM_PROVIDER_HOSTS === 'true';
const CUSTOM_HOST_HINT = 'set ALLOW_CUSTOM_PROVIDER_HOSTS=true to allow self-hosted or internal hosts';
const hostEndsWith = (host: string, suffixes: string[]) => suffixes.some(suffix => host.toLowerCase().endsWith(suffix));
const noEmbeddedCredentials = (value: string) => {
  try {
    const url = new URL(value);
    return !url.username && !url.password;
  } catch { return false; }
};
const jiraUrl = httpUrl
  .refine(noEmbeddedCredentials, 'Jira URL must not contain embedded credentials')
  .refine(value => {
    if (customHostsAllowed()) return true;
    try { const url = new URL(value); return url.protocol === 'https:' && hostEndsWith(url.hostname, ['.atlassian.net', '.jira.com']); } catch { return false; }
  }, `Jira URL must be an https://*.atlassian.net address; ${CUSTOM_HOST_HINT}`);
const webhookUrl = httpUrl
  .refine(noEmbeddedCredentials, 'Webhook URL must not contain embedded credentials')
  .refine(value => {
    if (customHostsAllowed()) return true;
    try {
      const url = new URL(value);
      const host = url.hostname.toLowerCase().replace(/\.+$/, '');
      return url.protocol === 'https:' && isIP(host.replace(/^\[|\]$/g, '')) === 0 && host.includes('.') &&
        host !== 'localhost' && !hostEndsWith(host, ['.localhost', '.local', '.internal']);
    } catch { return false; }
  }, `Webhook URL must be an https:// address on a public host name; ${CUSTOM_HOST_HINT}`);
const freshDomainSchema = z.preprocess((val) => {
  if (typeof val !== 'string') return val;
  const str = val.trim();
  try {
    if (str.startsWith('http://') || str.startsWith('https://')) {
      const u = new URL(str);
      return u.hostname + (u.port ? `:${u.port}` : '');
    }
  } catch { /* unparseable URL: fall back to the plain-host handling below */ }
  return str.replace(/\/.*$/, '').trim();
}, text.regex(/^(?:https?:\/\/)?[a-zA-Z0-9.-]+(?::\d+)?$/)
  .refine(value => customHostsAllowed() || hostEndsWith(value.replace(/^https?:\/\//, ''), ['.freshservice.com', '.freshdesk.com']),
    `Freshworks domain must be *.freshservice.com or *.freshdesk.com; ${CUSTOM_HOST_HINT}`));

const notificationSchema = z.object({
  name: text.max(120), enabled: z.boolean(), channel: z.enum(['SLACK', 'TEAMS', 'TEAMS_WORKFLOW', 'DISCORD', 'OPSGENIE', 'GENERIC_WEBHOOK']),
  webhookUrl: z.union([webhookUrl, z.string().trim().length(0)]).default(''),
  // Sent in an Authorization header: only characters of an Opsgenie key, so it cannot inject headers.
  apiKey: z.string().trim().regex(/^(?:[A-Za-z0-9-]{1,128})?$/, 'API key may contain only letters, digits and hyphens (max 128)').default(''),
  opsgenieRegion: z.enum(['US', 'EU', 'JSM']).optional(),
  notifyOnFailure: z.boolean().default(true), notifyOnPermanentFailOnly: z.boolean().default(true),
  // Routing has no default here: an update that omits a field keeps the stored one instead of widening the destination.
  integrationIds: z.array(text.max(200)).max(500).transform(ids => [...new Set(ids)]).optional(),
  includeSystemAlerts: z.boolean().optional(),
  // An HMAC key both sides must hold byte for byte, so it is never trimmed; the fixed message never quotes it.
  signingSecret: z.string().regex(/^(?:[\x21-\x7e]{16,256})?$/, 'Signing secret must be 16 to 256 printable ASCII characters without spaces').default('')
});

/** Never expose webhook credentials from saved notification records. */
function safeNotification<T extends NotificationConfig>(config: T) {
  const { webhookUrl: stored, apiKey: storedKey, signingSecret, ...rest } = config;
  let webhookUrlMasked = '';
  try { if (stored) webhookUrlMasked = `${new URL(stored).origin}/…${stored.slice(-4)}`; } catch { webhookUrlMasked = '…'; }
  return {
    ...rest, webhookUrl: '', webhookConfigured: Boolean(stored), webhookUrlMasked,
    // A short key would be mostly visible in its last four characters.
    apiKey: '', apiKeyConfigured: Boolean(storedKey), apiKeyMasked: storedKey ? (storedKey.length >= 16 ? `…${storedKey.slice(-4)}` : '…') : '',
    // No masked form: no part of an HMAC key is shown.
    signingSecretConfigured: Boolean(signingSecret),
    // The routing as it applies, so a record saved before these fields existed reads like any other.
    integrationIds: rest.integrationIds ?? [], includeSystemAlerts: rest.includeSystemAlerts !== false
  };
}

/**
 * Body of a 400 validation response. `flatten()` groups issues by the first path segment only, so everything
 * inside `config` collapses into one key; `fields` adds the full path (`config.baseUrl`) for each failing field.
 * `formErrors` and `fieldErrors` are kept as they were.
 */
function validationDetails(error: z.ZodError) {
  const fields: Record<string, string[]> = {};
  for (const issue of error.issues) {
    const messages = (fields[issue.path.join('.') || '_form'] ??= []);
    if (!messages.includes(issue.message)) messages.push(issue.message);
  }
  return { ...error.flatten(), fields };
}

const connectionName = text.max(120);
/**
 * One rule of a declarative apply (POST /api/integrations/apply): the import schema with a required slug, and the
 * rule's connections named (as the export names them) instead of referenced by id.
 */
const applyItemSchema = importItemSchema.extend({
  slug: z.string({ error: 'slug is required: apply finds the rule to create or update by its slug' }).trim().regex(SLUG_PATTERN, SLUG_MESSAGE),
  jiraConnectionName: connectionName.optional(), freshConnectionName: connectionName.optional()
});
const serviceAgentId = z.preprocess(value => value === '' ? undefined : value, positiveId.optional());
/** `apiGateway` (scoped token / service account) is a request flag; the stored `cloudId` is never taken from the body. */
const jiraConfigFields = { baseUrl: jiraUrl, email: z.string().trim().email(), serviceAccountId: optionalText, apiGateway: z.boolean().optional() };
/** A *.freshdesk.com / *.freshservice.com domain fixes the platform; other hosts (custom hosts allowed) are not checked. */
const platformMatchesDomain = (config: { platform: string; domain: string }, ctx: z.RefinementCtx) => {
  const host = config.domain.replace(/^https?:\/\//, '').replace(/:\d+$/, '');
  const [domainPlatform, name] = hostEndsWith(host, ['.freshdesk.com']) ? ['freshdesk', 'Freshdesk']
    : hostEndsWith(host, ['.freshservice.com']) ? ['freshservice', 'Freshservice'] : [null, ''];
  if (domainPlatform && config.platform !== domainPlatform) {
    ctx.addIssue({ code: 'custom', path: ['platform'], message: `This domain is a ${name} account; choose the ${name} platform` });
  }
};
const freshConfigFields = { platform: z.enum(['freshservice', 'freshdesk']).default('freshservice'), domain: freshDomainSchema, serviceAgentId,
  // null or an empty string removes it (dates are then read and written in UTC); absent keeps the stored one on an update.
  dateTimezone: timeZoneSchema('dateTimezone') };
/** Body of PUT /connections/:id by connection type: the secret may be blank or absent, which keeps the stored one. */
const connectionUpdateSchemas = {
  jira: z.object({ name: connectionName.optional(), confirmSiteChange: z.boolean().optional(), config: z.object({ ...jiraConfigFields, apiToken: z.string().trim().optional() }) }),
  fresh: z.object({ name: connectionName.optional(), confirmSiteChange: z.boolean().optional(), config: z.object({ ...freshConfigFields, apiKey: z.string().trim().optional() }).superRefine(platformMatchesDomain) })
};

/** The one record a rule preview runs on (saved rule or draft). */
const previewTargetSchema = z.object({ jiraKey: text.regex(/^[A-Z][A-Z0-9_]*-\d+$/i).optional(), freshTicketId: positiveId.optional() });
const onePreviewTarget = (value: z.infer<typeof previewTargetSchema>) => (value.jiraKey !== undefined) !== (value.freshTicketId !== undefined);
const previewDirection = z.enum(['JIRA_TO_FRESH', 'FRESH_TO_JIRA']);
const oneBulkRule = (value: { integrationId?: string; rule?: unknown }) => (value.integrationId !== undefined) !== (value.rule !== undefined);
const ONE_BULK_RULE = 'Provide exactly one of integrationId or rule';

/** The pairs of one bulk link request (JFSHD-185). They are processed at the same time, so a record appears once. */
const linkPairsSchema = z.array(z.object({ jiraKey: text.toUpperCase().regex(/^[A-Z][A-Z0-9_]*-[1-9]\d*$/), freshTicketId: positiveId }).strict())
  .min(1).max(PAIRS_PER_REQUEST)
  .refine(pairs => new Set(pairs.map(pair => pair.jiraKey)).size === pairs.length && new Set(pairs.map(pair => pair.freshTicketId)).size === pairs.length,
    'Each Jira issue and each ticket may appear once');
/** A planned maintenance window (JFSHD-186); which local times exist, and which occur twice, is checked against the time zone by the service. */
const utcOffsetSchema = z.string().regex(/^[+-]\d{2}:\d{2}$/, 'must be a UTC offset such as +02:00').optional();
const maintenanceWindowSchema = z.object({
  connectionId: text.nullable(), start: text.optional(), startOffset: utcOffsetSchema, end: text, endOffset: utcOffsetSchema,
  timezone: z.string().trim().refine(isValidTimeZone, 'timezone must be an IANA time zone name such as Europe/Kyiv or UTC').transform(canonicalTimeZoneCase),
  resumeMode: z.enum(['AUTO', 'MANUAL']), reason: text.max(200)
}).strict();
const bodySchemas: Record<string, z.ZodTypeAny> = {
  '/connections/:id/diagnostics': z.object({ integrationId: text.optional(), projectKey: text.regex(/^[A-Za-z][A-Za-z0-9_]*$/).optional() }).strict()
    .refine(value => !(value.integrationId && value.projectKey), 'Provide at most one of integrationId or projectKey').optional(),
  '/connections': z.discriminatedUnion('type', [
    z.object({ type: z.literal('jira'), name: connectionName, config: z.object({ ...jiraConfigFields, apiToken: text }) }),
    z.object({ type: z.literal('fresh'), name: connectionName, config: z.object({ ...freshConfigFields, apiKey: text }).superRefine(platformMatchesDomain) })
  ]),
  '/settings/retention': z.object({ logsDays: z.number().int().min(1).max(365) }),
  '/settings/trace-retention': z.object({ traceHours: z.number().int().min(1).max(168), failedTraceDays: z.number().int().min(1).max(30), maxMb: z.number().int().min(100).max(102400) }),
  '/settings/maintenance': z.object({ paused: z.boolean() }).strict(),
  '/settings/maintenance/windows': maintenanceWindowSchema,
  '/settings/maintenance/windows/:id': maintenanceWindowSchema,
  '/settings/maintenance/windows/preview': maintenanceWindowSchema.extend({ id: text.optional() }),
  '/settings/backup': z.object({ enabled: z.boolean(), intervalHours: z.number().int().min(1).max(168), keep: z.number().int().min(1).max(90) }),
  '/settings/notifications': z.object({ enabled: z.boolean(), channel: z.enum(['SLACK', 'TEAMS', 'DISCORD', 'GENERIC_WEBHOOK']).default('SLACK'), webhookUrl: z.union([webhookUrl, z.literal('')]).default(''), notifyOnFailure: z.boolean().optional(), notifyOnPermanentFailOnly: z.boolean().optional() }),
  '/notifications': notificationSchema,
  '/notifications/:id': notificationSchema,
  // changeNote is accepted here only: an export file or a preview draft never carries one. `organization` (the rule
  // editor's folder and tags) is stored beside the rule, never on it; absent keeps the stored folder and tags.
  '/integrations': integrationSchema.extend({ changeNote: changeNoteSchema, organization: ruleOrganizationSchema.optional() }),
  '/integrations/:id/organization': ruleOrganizationSchema,
  '/rule-folders': z.object({ name: folderNameSchema }).strict(),
  '/rule-folders/:id': z.object({ name: folderNameSchema }).strict(),
  '/integrations/:id/revisions/:version/rollback': z.object({ changeNote: changeNoteSchema }).strict().optional(),
  '/integrations/auto-map': z.object({ jiraConnectionId: text, freshConnectionId: text, jiraProjectKey: text, jiraIssueType: text, direction: directionSchema, freshWorkspaceId: optionalId }),
  '/migration/dry-run': z.object({ integrationId: text, direction: z.enum(['JIRA_TO_FRESH', 'FRESH_TO_JIRA']), query: optionalText }),
  '/migration/start': z.object({ integrationId: text, direction: z.enum(['JIRA_TO_FRESH', 'FRESH_TO_JIRA']), query: optionalText }),
  '/sync/manual': z.object({ jiraKey: text.optional(), freshTicketId: positiveId.optional(), integrationId: text.optional(),
    resumeCreationRecovery: z.literal(true).optional() })
    .refine(value => Boolean(value.jiraKey) !== Boolean(value.freshTicketId), 'Provide exactly one entity identifier'),
  '/integrations/:id/preview': previewTargetSchema.refine(onePreviewTarget, 'Provide exactly one of jiraKey or freshTicketId'),
  '/integrations/preview-draft': previewTargetSchema.extend({ rule: integrationSchema })
    .refine(onePreviewTarget, 'Provide exactly one of jiraKey or freshTicketId'),
  '/integrations/preview-bulk/records': z.object({
    integrationId: text.optional(), rule: integrationSchema.optional(), direction: previewDirection,
    source: z.enum(['LINKED', 'QUERY']), query: optionalText, limit: z.number().int().min(1).max(200).default(50)
  }).refine(oneBulkRule, ONE_BULK_RULE).refine(value => value.source === 'QUERY' || !value.query, 'query is only used with the QUERY source'),
  '/integrations/preview-bulk': z.object({
    integrationId: text.optional(), rule: integrationSchema.optional(), direction: previewDirection,
    records: z.array(z.union([z.number().int().positive().transform(String), text])).min(1).max(10)
  }).refine(oneBulkRule, ONE_BULK_RULE).superRefine((value, ctx) => {
    const pattern = value.direction === 'JIRA_TO_FRESH' ? /^[A-Z][A-Z0-9_]*-\d+$/i : /^[1-9]\d*$/;
    const message = value.direction === 'JIRA_TO_FRESH' ? 'records must be Jira issue keys' : 'records must be Freshworks ticket ids';
    if (value.records.some(record => !pattern.test(record))) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['records'], message });
  }),
  '/integrations/routing-check': previewTargetSchema.extend({ connectionId: text, rule: integrationSchema.optional() })
    .refine(onePreviewTarget, 'Provide exactly one of jiraKey or freshTicketId'),
  '/jira/jql/test': z.object({ connectionId: text, jql: text, projectKey: optionalText, issueType: optionalText }),
  '/integrations/:id/creation-intents/resolve': z.discriminatedUnion('direction', [
    z.object({ direction: z.literal('JIRA_TO_FRESH'), sourceId: text.regex(/^[A-Z][A-Z0-9_]*-\d+$/i), freshTicketId: positiveId }).strict(),
    z.object({ direction: z.literal('FRESH_TO_JIRA'), sourceId: text.regex(/^[1-9]\d*$/), jiraKey: text.regex(/^[A-Z][A-Z0-9_]*-\d+$/i) }).strict()
  ]),
  '/integrations/:id/creation-intents/reject': z.discriminatedUnion('direction', [
    z.object({ direction: z.literal('JIRA_TO_FRESH'), sourceId: text.regex(/^[A-Z][A-Z0-9_]*-\d+$/i), marker: z.string().regex(/^syncintent[a-f0-9]{32}$/),
      createdAt: z.string().min(1).max(40), noRecordContainsMarker: z.literal(true), markerSearchedManually: z.literal(true).optional() }).strict(),
    z.object({ direction: z.literal('FRESH_TO_JIRA'), sourceId: text.regex(/^[1-9]\d*$/), marker: z.string().regex(/^syncintent[a-f0-9]{32}$/),
      createdAt: z.string().min(1).max(40), noRecordContainsMarker: z.literal(true), markerSearchedManually: z.literal(true).optional() }).strict()
  ]),
  '/integrations/:id/links': z.object({
    jiraKey: text.regex(/^[A-Z][A-Z0-9_]*-\d+$/i),
    freshTicketId: positiveId,
    initialDirection: z.enum(['NONE', 'JIRA_TO_FRESH', 'FRESH_TO_JIRA']).default('NONE'),
    pairingArtifacts: z.boolean().default(true),
    allowSubtaskMirroring: z.boolean().default(false)
  }).strict(),
  '/integrations/:id/links/bulk/check': z.object({ pairs: linkPairsSchema }).strict(),
  '/integrations/:id/links/bulk': z.object({ pairs: linkPairsSchema, basis: text }).strict(),
  '/integrations/:id/links/:linkId/unlink': z.object({ jiraKey: text, freshTicketId: positiveId, suppressRediscovery: z.boolean() }).strict(),
  '/integrations/:id/links/:linkId/resync': z.object({ direction: z.enum(['JIRA_TO_FRESH', 'FRESH_TO_JIRA']).optional() }).strict().optional(),
  '/integrations/:id/reconcile-links': z.object({ since: z.iso.datetime({ offset: true }).optional() }).strict().optional()
};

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

/** What both bulk preview routes take: a saved rule's id or a draft, and the direction. */
type BulkPreviewBody = { integrationId?: string; rule?: Parameters<typeof buildIntegrationRule>[0]; direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA' };

/** Applies POST /integrations defaults for absent optional fields, preserving values from an existing rule. */
function buildIntegrationRule(body: Omit<Partial<IntegrationRule>, keyof NullableRuleSettings> & NullableRuleSettings & Pick<IntegrationRule, 'jiraProjectKey' | 'jiraIssueType'>,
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

/** The 400 message when a rule names a connection of the wrong type. Types come from the rows, so nothing is decrypted. */
function connectionTypeError(db: AppDatabase, rule: Pick<IntegrationRule, 'jiraConnectionId' | 'freshConnectionId'>): string | null {
  const connectionTypes = new Map(db.getConnectionSummaries().map(connection => [connection.id, connection.type]));
  if (rule.jiraConnectionId && connectionTypes.get(rule.jiraConnectionId) !== 'jira') return 'jiraConnectionId does not refer to a Jira connection';
  if (rule.freshConnectionId && connectionTypes.get(rule.freshConnectionId) !== 'fresh') return 'freshConnectionId does not refer to a Freshworks connection';
  return null;
}

/** The issue type of a `getProjectFieldsAndStatuses` payload with this name (case-insensitive), if the project has it. */
function projectIssueType(meta: any, name: string): any {
  const issueTypes: any[] = meta.issueTypes || meta.project?.issueTypes || [];
  return issueTypes.find(item => String(item?.name ?? '').toLowerCase() === name.toLowerCase());
}

/**
 * The JQL a wizard JQL test sends: the project and issue type scoped as polling scopes them, then the operator's JQL in
 * parentheses. A trailing `ORDER BY ...` (nothing quoted or parenthesised after it) is removed first, because it cannot
 * stand inside the parentheses; one this simple pattern misses makes Jira answer 400, which the test shows as invalid.
 * Null when nothing is left after the ORDER BY is removed.
 */
function scopedTestJql(jql: string, projectKey?: string, issueType?: string): string | null {
  const filter = jql.replace(/(?:^|\s)order\s+by\s[^"'()]*$/i, '').trim();
  if (!filter) return null;
  return [projectKey && `project = ${JSON.stringify(projectKey)}`, issueType && `issuetype = ${JSON.stringify(issueType)}`, `(${filter})`]
    .filter(Boolean).join(' AND ');
}

/** Distinct statuses (by name) of a Jira `/project/:key/statuses` payload, with their category name. */
function collectProjectStatuses(meta: any): Array<{ id: string; name: string; category?: string }> {
  const map = new Map<string, { id: string; name: string; category?: string }>();
  if (Array.isArray(meta?.statuses)) {
    for (const item of meta.statuses) {
      if (!Array.isArray(item?.statuses)) continue;
      for (const s of item.statuses) {
        if (s?.name && !map.has(s.name.toLowerCase())) map.set(s.name.toLowerCase(), { id: String(s.id), name: s.name, category: s.statusCategory?.name });
      }
    }
  }
  return Array.from(map.values());
}

/** A browser sends empty or blank fields for unset filters: they mean "absent", not an invalid value. */
const blankAsAbsent = <T extends z.ZodType>(schema: T) =>
  z.preprocess(value => (typeof value === 'string' ? (value.trim() === '' ? undefined : value.trim()) : value), schema);

const logFilterShape = {
  status: blankAsAbsent(z.enum(['SUCCESS', 'FAILED', 'SKIPPED']).optional()),
  q: blankAsAbsent(z.string().max(200).optional()),
  integrationId: blankAsAbsent(z.string().min(1).max(200).optional()),
  triggerSource: blankAsAbsent(z.enum(['POLLING', 'MANUAL', 'MIGRATION', 'RESYNC_CHECKS']).optional()),
  direction: blankAsAbsent(z.enum(['JIRA_TO_FRESH', 'FRESH_TO_JIRA']).optional()),
  from: blankAsAbsent(z.string().max(40).optional()),
  to: blankAsAbsent(z.string().max(40).optional())
};

/** The last second a 'YYYY-MM-DD HH:MM:SS' bound can name. */
const LOG_BOUND_MAX_MS = Date.UTC(9999, 11, 31, 23, 59, 59);

/**
 * 'YYYY-MM-DD' or an ISO 8601 datetime (UTC when it has no offset) as the 'YYYY-MM-DD HH:MM:SS' UTC text of
 * `created_at`. A date-only `to` is the start of the next day, so it includes the whole day; the upper bound is
 * exclusive. Null when the value is not a valid date.
 */
function parseLogBound(value: string, isTo: boolean): string | null {
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  let ms: number;
  if (dateOnly) {
    ms = Date.UTC(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]));
    if (new Date(ms).toISOString().slice(0, 10) !== value) return null;
    if (isTo) ms += 86_400_000;
  } else {
    const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2}):?(\d{2}))?$/i.exec(value);
    if (!parts) return null;
    // Date.parse rolls impossible values over (2026-02-30 becomes 2026-03-02, 24:00 the next day): check each part.
    const day = Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]));
    if (new Date(day).toISOString().slice(0, 10) !== value.slice(0, 10)) return null;
    if (Number(parts[4]) > 23 || Number(parts[5]) > 59 || Number(parts[6] ?? 0) > 59) return null;
    if (Number(parts[7] ?? 0) > 23 || Number(parts[8] ?? 0) > 59) return null;
    ms = Date.parse(/(Z|[+-]\d{2}:?\d{2})$/i.test(value) ? value : `${value}Z`);
    if (!Number.isFinite(ms)) return null;
    // created_at has whole seconds: round down a lower bound and up the exclusive upper bound.
    ms = isTo ? Math.ceil(ms / 1000) * 1000 : Math.floor(ms / 1000) * 1000;
  }
  // Past year 9999 toISOString writes '+010000-…', which sorts before every created_at: cap at the last representable second.
  return new Date(Math.min(ms, LOG_BOUND_MAX_MS)).toISOString().slice(0, 19).replace('T', ' ');
}

const traceFilterShape = {
  kind: blankAsAbsent(z.enum(['RUN', 'POLL']).optional()),
  integrationId: blankAsAbsent(z.string().min(1).max(200).optional()),
  direction: blankAsAbsent(z.enum(['JIRA_TO_FRESH', 'FRESH_TO_JIRA']).optional()),
  failed: blankAsAbsent(z.literal('true').optional()),
  record: blankAsAbsent(z.string().max(200).optional()),
  runId: blankAsAbsent(z.string().min(1).max(100).optional()),
  from: blankAsAbsent(z.string().max(40).optional()),
  to: blankAsAbsent(z.string().max(40).optional())
};

/**
 * Trace search filters of a validated query, or null for an invalid date or a `from` that is not before `to`. The
 * bounds parse like the log filters, as epoch milliseconds. A record of digits (with or without `#`) is a Freshworks
 * ticket id and is searched as `#<id>`; anything else (a Jira key) as given.
 */
function toTraceFilters(query: { kind?: 'RUN' | 'POLL'; integrationId?: string; direction?: TraceListFilters['direction']; failed?: 'true'; record?: string; runId?: string; from?: string; to?: string }): TraceListFilters | null {
  const bound = (value: string | undefined, isTo: boolean): number | undefined | null => {
    if (value === undefined) return undefined;
    const text = parseLogBound(value, isTo);
    return text === null ? null : Date.parse(`${text.replace(' ', 'T')}Z`);
  };
  const from = bound(query.from, false);
  const to = bound(query.to, true);
  if (from === null || to === null) return null;
  if (from !== undefined && to !== undefined && from >= to) return null;
  const digits = /^#?(\d+)$/.exec(query.record ?? '');
  // A Jira key is stored as Jira writes it (upper case), like the Activity logs' exact search (logEntryFilter).
  const record = query.record === undefined ? undefined : digits ? `#${digits[1].replace(/^0+(?=\d)/, '')}`
    : /^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(query.record) ? query.record.toUpperCase() : query.record;
  const filters: TraceListFilters = { kind: query.kind, integrationId: query.integrationId, direction: query.direction,
    failed: query.failed === 'true' ? true : undefined, record, runId: query.runId, from, to };
  for (const key of Object.keys(filters) as Array<keyof TraceListFilters>) if (filters[key] === undefined) delete filters[key];
  return filters;
}

/** Normalised search filters of a validated query, or null for an invalid date or a `from` that is not before `to`. */
function toLogFilters(query: { status?: LogRunFilters['status']; q?: string; integrationId?: string; triggerSource?: LogRunFilters['triggerSource']; direction?: LogRunFilters['direction']; from?: string; to?: string }): LogRunFilters | null {
  const from = query.from === undefined ? undefined : parseLogBound(query.from, false);
  const to = query.to === undefined ? undefined : parseLogBound(query.to, true);
  if (from === null || to === null) return null;
  if (from !== undefined && to !== undefined && from >= to) return null;
  const filters: LogRunFilters = { status: query.status, q: query.q, integrationId: query.integrationId, triggerSource: query.triggerSource, direction: query.direction, from, to };
  for (const key of Object.keys(filters) as Array<keyof LogRunFilters>) if (filters[key] === undefined) delete filters[key];
  return filters;
}

export async function apiRoutes(
  fastify: FastifyInstance,
  opts: { db: AppDatabase; migrationEngine: MigrationEngine; alertService: AlertService; syncEngine?: SyncEngine; backupService?: BackupService; rateLimitPause?: RateLimitPause; queueWorker?: QueueWorker; pollingService?: PollingService; traceStore?: TraceStore; metadataChecks?: MetadataCheckService; now?: () => number }
) {
  const { db, migrationEngine, alertService } = opts;
  const syncEngine = opts.syncEngine || new SyncEngine(db, alertService, opts.rateLimitPause);
  const backupService = opts.backupService ?? new BackupService(db);
  const traceStore = opts.traceStore;
  const creationIntents = new CreationIntentService(db, integrationId => syncEngine.getClients(integrationId),
    { withRecordLocks: (keys, work) => syncEngine.withRecordLocks(keys, work), rateLimitPause: opts.rateLimitPause, now: opts.now });
  const manualLinks = new ManualLinkService(db, syncEngine);
  const metadataChecks = opts.metadataChecks ?? new MetadataCheckService({ db, syncEngine, rateLimitPause: opts.rateLimitPause, now: opts.now });
  const managementToken = process.env.MANAGEMENT_API_TOKEN?.trim();
  const now = opts.now ?? Date.now;
  type AuthMode = AdminAuthMode;
  const requestAuthMode = new WeakMap<FastifyRequest, AuthMode>();
  /** The token hash of a session-authenticated request (the cookie's hash, never the cookie): the actor is its prefix. */
  const requestSessionHash = new WeakMap<FastifyRequest, string>();
  /** Login and logout bypass the auth hook: their handlers set the identity of a successful login and of a revoked session. */
  const sessionChangeIdentity = new WeakMap<FastifyRequest, AuditIdentity>();
  const identityOf = (req: FastifyRequest): AuditIdentity | undefined => {
    const changed = sessionChangeIdentity.get(req);
    if (changed) return changed;
    const mode = requestAuthMode.get(req);
    return mode ? { authMode: mode, actor: adminActor(mode, requestSessionHash.get(req)) } : undefined;
  };
  /** The actor rule revisions record for this request (the same string as its admin audit entry). */
  const actorOf = (req: FastifyRequest): string => identityOf(req)?.actor ?? 'system';
  type LimiterEntry = { count: number; resetAt: number };
  const authFailures = new Map<string, LimiterEntry>();
  const authOverflow: LimiterEntry = { count: 0, resetAt: 0 };

  const getLimiterEntry = (ip: string, current: number): LimiterEntry | undefined => {
    let entry = authFailures.get(ip);
    if (entry && entry.resetAt <= current) { authFailures.delete(ip); entry = undefined; }
    if (!entry && authFailures.size >= AUTH_FAILURE_MAX_ENTRIES) {
      for (const [addr, item] of authFailures) if (item.resetAt <= current) authFailures.delete(addr);
      // Still full of active entries: untracked clients share one budget, so their guesses stay counted.
      if (authFailures.size >= AUTH_FAILURE_MAX_ENTRIES) {
        if (authOverflow.resetAt <= current) { authOverflow.count = 0; authOverflow.resetAt = current + AUTH_FAILURE_WINDOW_MS; }
        entry = authOverflow;
      }
    }
    return entry;
  };
  const recordAuthFailure = (ip: string, entry: LimiterEntry | undefined, current: number) => {
    if (entry) entry.count++;
    else authFailures.set(ip, { count: 1, resetAt: current + AUTH_FAILURE_WINDOW_MS });
  };
  const sendLockout = (reply: FastifyReply, entry: LimiterEntry, current: number) =>
    reply.code(429).header('Retry-After', String(Math.max(1, Math.ceil((entry.resetAt - current) / 1000))))
      .send({ error: 'Too many failed authentication attempts' });

  const enforceSameOrigin = (req: FastifyRequest, reply: FastifyReply): boolean => {
    const check = verifySameOrigin(req);
    if (check.ok) return true;
    if (check.protocolMismatch) {
      req.log.warn(
        { origin: check.origin, expected: check.expected },
        'Cross-origin request rejected due to protocol mismatch; if running behind a TLS reverse proxy (e.g. Dokploy/Traefik/nginx), configure TRUST_PROXY and forward X-Forwarded-Proto'
      );
    } else {
      req.log.warn({ origin: check.origin, expected: check.expected }, 'Cross-origin request rejected');
    }
    void reply.code(403).send({ error: 'Cross-origin request rejected' });
    return false;
  };

  fastify.addHook('onSend', async (_req, reply, payload) => {
    if (!reply.hasHeader('cache-control')) reply.header('cache-control', 'no-store');
    return payload;
  });

  fastify.addHook('onRequest', async (req, reply) => {
    const pathname = req.url.split('?')[0];
    if (req.method === 'GET' && pathname === '/api/health') return;
    if (req.method === 'POST' && (pathname === '/api/login' || pathname === '/api/logout')) return;
    if (isInsecureLocalMode(managementToken)) {
      requestAuthMode.set(req, 'insecure_local');
      return;
    }
    const current = now();
    const entry = getLimiterEntry(req.ip, current);
    // A locked-out client is refused before its token is looked at, so no guess is evaluated during lockout.
    if (entry && entry.count >= AUTH_FAILURE_LIMIT) {
      return sendLockout(reply, entry, current);
    }
    const supplied = req.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
    if (supplied !== undefined) {
      if (managementToken && safeTokenEqual(supplied, managementToken)) {
        requestAuthMode.set(req, 'bearer');
        return;
      }
      recordAuthFailure(req.ip, entry, current);
      return reply.code(401).send({ error: 'Management API authentication required' });
    }
    const session = hasValidRequestSession(req, db, managementToken, current);
    if (session.valid) {
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !enforceSameOrigin(req, reply)) return;
      requestAuthMode.set(req, 'session');
      if (session.tokenHash) requestSessionHash.set(req, session.tokenHash);
      return;
    }
    // Missing or expired/revoked cookies never increment the IP failure counter; clear stale cookies so clients stop sending them.
    if (session.rawCookie) {
      reply.header('set-cookie', formatClearSessionCookie(isHttpsRequest(req)));
    }
    return reply.code(401).send({ error: 'Management API authentication required' });
  });
  fastify.addHook('preValidation', async (req, reply) => {
    const route = req.routeOptions.url?.replace(/^\/api/, '') || '';
    const schema = req.method === 'POST' || req.method === 'PUT' ? bodySchemas[route] : undefined;
    if (req.method === 'GET' && route === '/logs') {
      const query = z.object({ limit: z.coerce.number().int().min(1).max(500).optional(), offset: z.coerce.number().int().min(0).optional(), status: z.enum(['SUCCESS', 'FAILED', 'SKIPPED']).optional() }).safeParse(req.query);
      if (!query.success) return reply.code(400).send({ error: 'Invalid log query' });
    }
    if (!schema) return;
    const result = schema.safeParse(req.body);
    if (!result.success) return reply.code(400).send({ error: 'Invalid request body', details: validationDetails(result.error) });
    req.body = result.data;
  });
  // Every authenticated mutation request, refused ones included, is written to admin_audit_logs when it is answered.
  registerAdminAudit(fastify, db, identityOf);

  // --- Health Check ---
  fastify.get('/health', async (_req, reply) => {
    try {
      db.ping();
    } catch {
      return reply.code(503).send({ status: 'error', timestamp: new Date().toISOString() });
    }
    return {
      status: 'ok',
      uptime: process.uptime(),
      timestamp: new Date().toISOString()
    };
  });

  // Authenticated: the auth hook exempts only the exact path /api/health.
  const logInboxGroupError = (req: FastifyRequest): InboxErrorHandler => (group, err) =>
    req.log.error({ group, err: serializeErrorSafely(err) }, 'Inbox group could not be evaluated');

  // The Inbox counts come from the same synchronous snapshot as the report (no await in between).
  fastify.get('/health/details', async (req, reply) => {
    const nowMs = now();
    const report = buildHealthReport(db, backupService, opts.rateLimitPause, nowMs, opts.traceStore);
    if (report.status !== 'error') {
      try {
        report.inbox = inboxSummary(db, report, nowMs, logInboxGroupError(req));
      } catch (err) {
        report.inbox = null;
        req.log.error({ err: serializeErrorSafely(err) }, 'Inbox summary failed');
      }
    }
    return reply.code(report.status === 'error' ? 503 : 200).send(report);
  });

  fastify.get('/inbox', async (req, reply) => {
    const query = z.object({
      view: z.literal('groups').optional(),
      integrationId: z.string().trim().min(1).max(200).optional(),
      direction: z.enum(['JIRA_TO_FRESH', 'FRESH_TO_JIRA']).optional(),
      category: z.enum(ERROR_CATEGORIES).optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
      offset: z.coerce.number().int().min(0).optional()
    }).strict().safeParse(req.query);
    // Filters and paging belong to the groups view; without it the route answers exactly as before.
    if (!query.success || (!query.data.view && Object.keys(query.data).length > 0)) return reply.code(400).send({ error: 'Invalid inbox query' });
    const nowMs = now();
    const report = buildHealthReport(db, backupService, opts.rateLimitPause, nowMs);
    if (report.status === 'error') return reply.code(503).send({ error: 'Database is not responding' });
    if (!query.data.view) return inboxDetails(db, report, nowMs, logInboxGroupError(req));
    const { view: _view, limit = 50, offset = 0, ...filters } = query.data;
    return inboxDetailsWithJobGroups(db, report, nowMs, { ...filters, limit, offset }, logInboxGroupError(req),
      err => req.log.error({ err: serializeErrorSafely(err) }, 'Inbox job groups could not be built'));
  });

  // One page of a job group of the Inbox: the same evaluation as GET /api/inbox, read-only, no provider call.
  fastify.get('/inbox/job-groups/:groupId', async (req, reply) => {
    const params = z.object({ groupId: z.string().regex(/^[0-9a-f]{24}$/) }).safeParse(req.params);
    const query = z.object({
      limit: z.coerce.number().int().min(1).max(200).default(50),
      offset: z.coerce.number().int().min(0).default(0),
      // A Jira issue key, or a Freshworks ticket id with or without '#'.
      record: z.string().trim().regex(/^(?:[A-Za-z][A-Za-z0-9_]{0,49}-\d{1,15}|#?[1-9]\d{0,14})$/).optional()
    }).strict().safeParse(req.query);
    if (!params.success || !query.success) return reply.code(400).send({ error: 'Invalid job group query' });
    const nowMs = now();
    const report = buildHealthReport(db, backupService, opts.rateLimitPause, nowMs);
    if (report.status === 'error') return reply.code(503).send({ error: 'Database is not responding' });
    const { record, ...page } = query.data;
    const target = record === undefined ? undefined
      : /^#?\d+$/.test(record) ? { freshTicketId: Number(record.replace('#', '')) } : { jiraKey: record.toUpperCase() };
    return inboxJobGroupPage(db, report, nowMs, params.data.groupId, { ...page, record: target }, logInboxGroupError(req));
  });

  fastify.get('/metrics', async (_req, reply) => {
    return reply.type(METRICS_CONTENT_TYPE).send(renderMetrics(db, backupService, { rateLimitPause: opts.rateLimitPause, queueWorker: opts.queueWorker, traceStore: opts.traceStore }));
  });

  // --- Dashboard Session Authentication ---
  fastify.post('/login', async (req: FastifyRequest, reply: FastifyReply) => {
    if (!enforceSameOrigin(req, reply)) return;
    if (isInsecureLocalMode(managementToken)) {
      return { authenticated: true, mode: 'insecure_local' as const };
    }
    const current = now();
    const entry = getLimiterEntry(req.ip, current);
    if (entry && entry.count >= AUTH_FAILURE_LIMIT) {
      return sendLockout(reply, entry, current);
    }
    const parsed = z.object({ token: z.string().trim().min(1) }).safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'Management token is required' });
    }
    if (!managementToken || !safeTokenEqual(parsed.data.token, managementToken)) {
      recordAuthFailure(req.ip, entry, current);
      return reply.code(401).send({ error: 'Invalid management token' });
    }
    const rawSession = generateSessionToken();
    const ttlMs = sessionTtlMs();
    const expiresAt = current + ttlMs;
    const sessionHash = hashSessionToken(rawSession);
    db.createSession(sessionHash, managementTokenDigest(managementToken), current, expiresAt);
    // Only a successful login is audited: failed ones would let anyone write rows.
    sessionChangeIdentity.set(req, { authMode: 'session', actor: adminActor('session', sessionHash) });
    reply.header('set-cookie', formatSessionCookie(rawSession, ttlMs / 1000, isHttpsRequest(req)));
    return { authenticated: true, expiresAt: new Date(expiresAt).toISOString() };
  });

  fastify.post('/logout', async (req: FastifyRequest, reply: FastifyReply) => {
    if (!enforceSameOrigin(req, reply)) return;
    const rawCookie = readSessionCookie(req);
    if (rawCookie) {
      const sessionHash = hashSessionToken(rawCookie);
      // Audited only when a session was revoked, so a request with any cookie value cannot write rows.
      if (db.deleteSession(sessionHash)) sessionChangeIdentity.set(req, { authMode: 'session', actor: adminActor('session', sessionHash) });
    }
    reply.header('set-cookie', formatClearSessionCookie(isHttpsRequest(req)));
    return { ok: true };
  });

  fastify.get('/session', async (req: FastifyRequest) => {
    const mode = requestAuthMode.get(req) ?? 'session';
    return { authenticated: true, mode, canLogout: mode === 'session' };
  });

  // --- Dashboard Statistics ---
  fastify.get('/polling/status', async () => ({ states: db.getPollingStates() }));

  fastify.get('/stats', async () => {
    return db.getStats();
  });

  // Per-day sync_logs aggregates (UTC), zero-filled, oldest first.
  fastify.get('/stats/daily', async (req: FastifyRequest<{ Querystring: { days?: string } }>, reply: FastifyReply) => {
    const query = z.object({ days: z.coerce.number().int().min(1).max(90).default(14) }).safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: 'Invalid stats query' });
    return { days: db.getDailyStats(query.data.days) };
  });

  // Queue jobs finished per UTC hour over the last 24 hours (COMPLETED and FAILED), zero-filled, oldest first.
  fastify.get('/stats/queue-hourly', async () => ({ hours: db.getQueueHourlyStats(24) }));

  // --- Connections: named Jira sites and Freshworks accounts ---
  /** Credentials never leave the server: only an allowlist of non-secret fields is returned. */
  const safeConnection = (connection: Connection) => {
    const usedBy = db.getIntegrationsUsingConnection(connection.id);
    const base = { id: connection.id, name: connection.name, type: connection.type, createdAt: connection.createdAt, updatedAt: connection.updatedAt, usedBy };
    if (connection.type === 'jira') {
      const { baseUrl, email, serviceAccountId, cloudId } = connection.config;
      return { ...base, config: { baseUrl, email, serviceAccountId, ...(cloudId ? { cloudId } : {}) } };
    }
    const { platform, domain, serviceAgentId, dateTimezone } = connection.config;
    return { ...base, config: { platform, domain, serviceAgentId, dateTimezone } };
  };
  /** A connection whose configuration cannot be read: no `config`, only the fixed reason (never the stored text). */
  const unreadableConnection = (connection: UnreadableConnection) => ({
    id: connection.id, name: connection.name, type: connection.type, createdAt: connection.createdAt, updatedAt: connection.updatedAt,
    usedBy: db.getIntegrationsUsingConnection(connection.id), unreadable: true as const, error: connection.unreadable.message
  });

  /** Tests the credentials against the provider and fills in the bot identity when none was given. */
  const verifyConnection = async (type: Connection['type'], config: JiraConfig | FreshConfig, log: FastifyRequest['log']):
    Promise<{ ok: true; config: JiraConfig | FreshConfig; user?: any; agent?: any } | { ok: false; error: string }> => {
    if (type === 'jira') {
      const jira = config as JiraConfig;
      const test = await new JiraClient(jira).testConnection();
      if (!test.success) {
        // A scoped token (always the case for service accounts) is rejected on the site URL with a bare 401.
        const hint = test.status === 401 && !jira.cloudId
          ? '. If this is a scoped API token or a service account, enable "Scoped API token / service account"' : '';
        return { ok: false, error: `Connection failed: ${test.error}${hint}` };
      }
      return { ok: true, user: test.user, config: { ...jira, serviceAccountId: jira.serviceAccountId || test.user?.accountId } };
    }
    // A removed time zone (null) is stored as an absent one.
    const fresh = { ...config as FreshConfig, dateTimezone: (config as FreshConfig).dateTimezone ?? undefined };
    const test = await new FreshClient(fresh).testConnection();
    if (!test.success) {
      log.warn({ error: test.error, domain: fresh.domain, platform: fresh.platform }, 'Freshworks connection test failed');
      return { ok: false, error: `Connection failed: ${test.error}` };
    }
    return { ok: true, agent: test.agent, config: { ...fresh, serviceAgentId: fresh.serviceAgentId || test.agent?.id } };
  };

  /**
   * Turns the `apiGateway` request flag into the stored route: a resolved `cloudId` for scoped tokens, none otherwise.
   * Runs after the request checks and right before the credential test, so a rejected request makes no remote call.
   */
  const withJiraRoute = async (config: JiraConfig & { apiGateway?: boolean }): Promise<{ ok: true; config: JiraConfig } | { ok: false; error: string }> => {
    const { apiGateway, ...rest } = config;
    if (!apiGateway) return { ok: true, config: rest };
    try {
      return { ok: true, config: { ...rest, cloudId: await JiraClient.resolveCloudId(rest.baseUrl) } };
    } catch (err) {
      return { ok: false, error: `Could not resolve the Jira cloud ID: ${err instanceof Error ? err.message : 'unknown error'}` };
    }
  };

  fastify.get('/connections', async (req: FastifyRequest, reply: FastifyReply) => {
    const query = z.object({ type: z.enum(['jira', 'fresh']).optional() }).strict().safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: 'Invalid connections query' });
    // One connection that cannot be read is listed with its reason instead of failing the list, so it can be replaced.
    return { connections: db.listConnections(query.data.type).map(entry => 'unreadable' in entry ? unreadableConnection(entry) : safeConnection(entry)) };
  });

  // What depends on a connection, for the operator to look at before changing it. Local data only: no provider is called.
  fastify.get<{ Params: { id: string } }>('/connections/:id/dependencies', async (req, reply) => {
    const dependencies = db.getConnectionDependencies(req.params.id);
    if (!dependencies) return reply.code(404).send({ error: 'Connection not found' });
    const response: ConnectionDependencies = { connectionId: req.params.id, generatedAt: new Date().toISOString(), ...dependencies };
    return response;
  });

  /** Audit summary of a connection write: name, type and site, and whether the secret was set, replaced or kept. Never the email or the secret. */
  const connectionAudit = (type: Connection['type'], name: string | undefined, config: { baseUrl?: string; domain?: string }, secret: 'set' | 'replaced' | 'kept') =>
    ({ name, type, site: type === 'jira' ? config.baseUrl : config.domain, [type === 'jira' ? 'apiToken' : 'apiKey']: secret });

  fastify.post('/connections', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = req.body as { type: Connection['type']; name: string; config: JiraConfig | FreshConfig };
    auditDetails(req, { summary: connectionAudit(body.type, body.name, body.config as { baseUrl?: string; domain?: string }, 'set') });
    const routed = body.type === 'jira' ? await withJiraRoute(body.config as JiraConfig) : { ok: true as const, config: body.config };
    if (!routed.ok) return reply.code(400).send({ error: routed.error });
    const verified = await verifyConnection(body.type, routed.config, req.log);
    if (!verified.ok) return reply.code(400).send({ error: verified.error });
    const now = new Date().toISOString();
    const connection = { id: crypto.randomUUID(), type: body.type, name: body.name, config: verified.config, createdAt: now, updatedAt: now } as Connection;
    db.saveConnection(connection);
    auditDetails(req, { resourceId: connection.id });
    return reply.code(201).send({ success: true, connection: safeConnection(db.getConnection(connection.id)!), user: verified.user, agent: verified.agent });
  });

  /** The 409 bodies of a site change name the rules that use the connection now: a list loaded earlier may be older. */
  const unreadableSiteConflictBody = (id: string) => ({
    error: 'This connection has synchronized records, and its stored configuration cannot be read, so the new site cannot be compared with the old one. ' +
      'Confirm only if it is the site those records were synchronized with.',
    requiresConfirmation: true,
    usedBy: db.getIntegrationsUsingConnection(id)
  });
  /**
   * PUT /connections/:id of a connection whose configuration cannot be read: the body replaces it whole. Nothing stored
   * is reused, so the secret is required, and a connection with synchronized records needs `confirmSiteChange`, because
   * its old site cannot be compared with the new one (Project Pitfalls §18, §25).
   */
  const replaceUnreadableConnection = async (req: FastifyRequest, reply: FastifyReply, unreadable: ConnectionUnreadableError) => {
    const type = unreadable.connectionType;
    const parsed = connectionUpdateSchemas[type].safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid request body', details: validationDetails(parsed.error) });
    const { name, config, confirmSiteChange } = parsed.data as { name?: string; config: any; confirmSiteChange?: boolean };
    const secretField = type === 'jira' ? 'apiToken' : 'apiKey';
    auditDetails(req, { summary: { ...connectionAudit(type, name, config, config[secretField] ? 'replaced' : 'kept'), unreadableReplaced: true } });
    if (!config[secretField]) {
      const message = `Enter the API ${type === 'jira' ? 'token' : 'key'}: the stored configuration of this connection cannot be read`;
      return reply.code(400).send({ error: 'Invalid request body', details: { formErrors: [], fieldErrors: { config: [message] }, fields: { [`config.${secretField}`]: [message] } } });
    }
    if (confirmSiteChange !== true && db.connectionHasSyncData(unreadable.connectionId)) return reply.code(409).send(unreadableSiteConflictBody(unreadable.connectionId));
    let replacement: JiraConfig | FreshConfig = config;
    if (type === 'jira') {
      const { serviceAccountId, ...rest } = config;
      const routed = await withJiraRoute({ ...rest, ...(serviceAccountId ? { serviceAccountId } : {}) });
      if (!routed.ok) return reply.code(400).send({ error: routed.error });
      replacement = routed.config;
    }
    const verified = await verifyConnection(type, replacement, req.log);
    if (!verified.ok) return reply.code(400).send({ error: verified.error });
    const result = db.replaceUnreadableConnection({ id: unreadable.connectionId, name, config: verified.config, confirmSiteChange });
    if (result.status === 'notFound') return reply.code(404).send({ error: 'Connection not found' });
    if (result.status === 'siteChangeRequiresConfirmation') return reply.code(409).send(unreadableSiteConflictBody(unreadable.connectionId));
    if (result.status === 'concurrentModification') {
      return reply.code(409).send({ error: 'Connection was modified concurrently; retry the update' });
    }
    return { success: true, connection: safeConnection(result.connection), user: verified.user, agent: verified.agent };
  };

  fastify.put<{ Params: { id: string } }>('/connections/:id', async (req, reply) => {
    let existing: Connection | null;
    try {
      existing = db.getConnection(req.params.id);
    } catch (error) {
      if (error instanceof ConnectionUnreadableError) return replaceUnreadableConnection(req, reply, error);
      throw error;
    }
    if (!existing) return reply.code(404).send({ error: 'Connection not found' });
    const parsed = connectionUpdateSchemas[existing.type].safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid request body', details: validationDetails(parsed.error) });
    const { name, config, confirmSiteChange } = parsed.data as { name?: string; config: any; confirmSiteChange?: boolean };
    // A blank secret keeps the stored one, but only while the credential target is unchanged: otherwise the
    // stored secret would be sent to the new host by the connection test.
    const secretField = existing.type === 'jira' ? 'apiToken' : 'apiKey';
    const reusedSecret = !config[secretField];
    auditDetails(req, { summary: { ...connectionAudit(existing.type, name ?? existing.name, config, reusedSecret ? 'kept' : 'replaced'),
      ...(confirmSiteChange === true && { siteChangeConfirmed: true }) } });
    if (reusedSecret && connectionTargetKey(existing.type, config) !== connectionTargetKey(existing.type, existing.config)) {
      const message = existing.type === 'jira'
        ? 'Re-enter the API token when changing the site URL or email'
        : 'Re-enter the API key when changing the domain or platform';
      return reply.code(400).send({ error: 'Invalid request body', details: { formErrors: [], fieldErrors: { config: [message] }, fields: { [`config.${secretField}`]: [message] } } });
    }
    const siteChangeConflictBody = () => ({
      error: 'This connection already has synchronized records; pointing it at a different site would pair them with unrelated records. Confirm the site change only if it is the same site under a new address.',
      requiresConfirmation: true,
      usedBy: db.getIntegrationsUsingConnection(existing.id)
    });
    // Existing links resolve the same keys/ids on whatever site the connection points at, so moving a connection
    // that has synchronized records to another site needs an explicit confirmation.
    if (connectionSiteKey(existing.type, config) !== connectionSiteKey(existing.type, existing.config)
      && confirmSiteChange !== true && db.connectionHasSyncData(existing.id)) {
      return reply.code(409).send(siteChangeConflictBody());
    }
    let merged: JiraConfig | FreshConfig;
    if (existing.type === 'jira') {
      const stored = existing.config as JiraConfig;
      // Another account (e.g. a move to a service account) has another accountId: a bot ID carried over unchanged
      // would make the echo filter skip the wrong author, so it is resolved again from the new credentials.
      const staleBotId = config.email.trim().toLowerCase() !== stored.email.trim().toLowerCase()
        && (config.serviceAccountId || '') === (stored.serviceAccountId || '');
      const { serviceAccountId, ...rest } = config;
      const routed = await withJiraRoute({ ...rest, ...(staleBotId || !serviceAccountId ? {} : { serviceAccountId }), apiToken: config.apiToken || stored.apiToken });
      if (!routed.ok) return reply.code(400).send({ error: routed.error });
      merged = routed.config;
    } else {
      const stored = existing.config as FreshConfig;
      merged = { ...config, dateTimezone: config.dateTimezone === undefined ? stored.dateTimezone : config.dateTimezone, apiKey: config.apiKey || stored.apiKey };
    }
    const verified = await verifyConnection(existing.type, merged, req.log);
    if (!verified.ok) return reply.code(400).send({ error: verified.error });
    // Re-check existence, concurrent edits, and confirmSiteChange atomically after verification.
    const result = db.updateConnectionIfSafe({
      id: existing.id,
      name,
      config: verified.config,
      expectedConfig: existing.config,
      reusedSecret,
      confirmSiteChange
    });
    if (result.status === 'notFound') return reply.code(404).send({ error: 'Connection not found' });
    if (result.status === 'siteChangeRequiresConfirmation') return reply.code(409).send(siteChangeConflictBody());
    if (result.status === 'concurrentModification') {
      return reply.code(409).send({ error: 'Connection was modified concurrently; retry the update' });
    }
    return { success: true, connection: safeConnection(result.connection), user: verified.user, agent: verified.agent };
  });

  fastify.delete<{ Params: { id: string } }>('/connections/:id', async (req, reply) => {
    const result = db.deleteConnection(req.params.id);
    if (result.status === 'notFound') return reply.code(404).send({ error: 'Connection not found' });
    if (result.status === 'inUse') {
      return reply.code(409).send({ error: `Connection is used by integrations: ${result.integrations.map(item => item.name).join(', ')}`, usedBy: result.integrations });
    }
    return { success: true };
  });

  fastify.post<{ Params: { id: string } }>('/connections/:id/test', async (req, reply) => {
    let existing: Connection | null;
    try {
      existing = db.getConnection(req.params.id);
    } catch (error) {
      // Nothing to test: the stored credentials cannot be read.
      if (error instanceof ConnectionUnreadableError) return reply.code(409).send({ error: error.message });
      throw error;
    }
    if (!existing) return reply.code(404).send({ error: 'Connection not found' });
    const verified = await verifyConnection(existing.type, existing.config, req.log);
    if (!verified.ok) return reply.code(400).send({ error: verified.error });
    return { success: true, user: verified.user, agent: verified.agent };
  });

  // Read-only checks of what the connection can do (JFSHD-187); a failed check is a row of the 200 answer.
  fastify.post<{ Params: { id: string } }>('/connections/:id/diagnostics', async (req, reply) => {
    try {
      return await diagnoseConnection({ db, syncEngine, rateLimitPause: opts.rateLimitPause, now }, req.params.id,
        (req.body ?? {}) as ConnectionDiagnosticsInput);
    } catch (error) {
      if (error instanceof ConnectionDiagnosticsError) return reply.code(error.statusCode).send({ error: error.message });
      throw error;
    }
  });

  // --- Settings: Alert Notifications (Slack / Teams / Discord / Opsgenie / Webhook) ---
  /**
   * preHandler of every notification route except the list and the discard: while the saved destinations cannot be read,
   * 409 with the fixed reason before anything is read or written. They cannot become unreadable while the service runs.
   */
  const requireReadableNotifications = async (_req: FastifyRequest, reply: FastifyReply) => {
    const unreadable = db.notificationsReadError();
    if (unreadable) return reply.code(409).send({ error: unreadable.message });
  };
  const readableNotifications = { preHandler: requireReadableNotifications };

  fastify.get('/settings/notifications', readableNotifications, async () => {
    const config = db.getNotificationConfig();
    if (!config) {
      return {
        enabled: false,
        channel: 'SLACK',
        webhookUrl: '',
        notifyOnFailure: true,
        notifyOnPermanentFailOnly: true
      };
    }
    return safeNotification(config);
  });

  fastify.post('/settings/notifications', readableNotifications, async (req: FastifyRequest, reply: FastifyReply) => {
    const body = req.body as NotificationConfig;
    const before = db.getNotificationConfig();
    auditDetails(req, { summary: { channel: body.channel, enabled: Boolean(body.enabled) } });
    // An empty URL keeps the stored one: the dashboard never receives it back.
    const webhookUrl = (body.webhookUrl || '').trim() || before?.webhookUrl || '';
    if (body.enabled && !webhookUrl) {
      return reply.code(400).send({ error: 'Webhook URL is required when notifications are enabled' });
    }

    db.setNotificationConfig({
      enabled: Boolean(body.enabled),
      channel: body.channel || 'SLACK',
      webhookUrl,
      notifyOnFailure: body.notifyOnFailure !== undefined ? body.notifyOnFailure : true,
      notifyOnPermanentFailOnly: body.notifyOnPermanentFailOnly !== undefined ? body.notifyOnPermanentFailOnly : true
    });

    alertService.refreshDestinations();
    auditDetails(req, { summary: notificationSecretsAudit(before, db.getNotificationConfig()) });
    return { success: true };
  });

  // --- Settings: Data retention ---
  fastify.get('/settings/retention', async () => logRetention(db));

  fastify.post('/settings/retention', async (req: FastifyRequest) => {
    const { logsDays } = req.body as { logsDays: number };
    auditDetails(req, { summary: { logsDays } });
    db.setSetting('retention_config', { logsDays });
    return { success: true, logsDays, source: 'settings' };
  });

  // --- Settings: Debug trace retention (the trace store purges on its own hourly timer too) ---
  fastify.get('/settings/trace-retention', async () => ({ ...traceRetention(db), status: traceStore ? traceStore.status() : null }));

  fastify.post('/settings/trace-retention', async (req: FastifyRequest) => {
    const { traceHours, failedTraceDays, maxMb } = req.body as { traceHours: number; failedTraceDays: number; maxMb: number };
    auditDetails(req, { summary: { traceHours, failedTraceDays, maxMb } });
    db.setSetting('trace_retention', { traceHours, failedTraceDays, maxMb });
    // Applies the new limits now; the purge never rejects and is not waited for.
    void traceStore?.purge(tracePurgeConfig(db)).catch(() => {});
    return { success: true, ...traceRetention(db) };
  });

  // --- Settings: Maintenance pause (polling, the queue worker and historical migrations hold; rules stay as they are) ---
  fastify.get('/settings/maintenance', async () => maintenanceState(db));

  fastify.post('/settings/maintenance', async (req: FastifyRequest) => {
    const { paused } = req.body as { paused: boolean };
    auditDetails(req, { summary: { paused } });
    const state = setMaintenancePaused(db, paused, new Date(now()));
    req.log.info({ maintenance: state }, paused ? 'Sync paused for maintenance' : 'Sync resumed after maintenance');
    return { success: true, ...state };
  });

  // Planned one-time windows (JFSHD-186), apart from the manual pause: ending one never lifts the pause, another window or a rate limit.
  const windowAudit = ({ connection, startsAt, endsAt, timezone, resumeMode }: MaintenanceWindow) => ({ connectionId: connection?.id ?? null, startsAt, endsAt, timezone, resumeMode });
  const sendWindowError = (reply: FastifyReply, error: unknown) => {
    if (error instanceof MaintenanceWindowError) return reply.code(error.statusCode).send({ error: error.message, ...error.details });
    throw error;
  };

  fastify.get('/settings/maintenance/windows', async (): Promise<MaintenanceWindowsResponse> => ({ windows: maintenanceWindows(db, now()) }));

  // The bounds with their UTC offset and the rules it would hold (a read-only POST, never audited).
  fastify.post('/settings/maintenance/windows/preview', async (req: FastifyRequest, reply: FastifyReply) => {
    const { id, ...request } = req.body as MaintenanceWindowRequest & { id?: string };
    try {
      return previewMaintenanceWindow(db, request, now(), id);
    } catch (error) {
      return sendWindowError(reply, error);
    }
  });

  fastify.post('/settings/maintenance/windows', async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      const window = createMaintenanceWindow(db, req.body as MaintenanceWindowRequest, now());
      auditDetails(req, { resourceId: window.id, summary: windowAudit(window) });
      return reply.code(201).send({ success: true, window });
    } catch (error) {
      return sendWindowError(reply, error);
    }
  });

  fastify.put('/settings/maintenance/windows/:id', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    try {
      const { window, changed } = updateMaintenanceWindow(db, req.params.id, req.body as MaintenanceWindowRequest, now());
      auditDetails(req, { summary: { ...windowAudit(window), changed } });
      return { success: true, window };
    } catch (error) {
      return sendWindowError(reply, error);
    }
  });

  // Cancels an upcoming window, or resumes sync from one in effect.
  fastify.post('/settings/maintenance/windows/:id/end', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    try {
      const { window, result } = endMaintenanceWindow(db, req.params.id, now());
      auditDetails(req, { summary: { ...windowAudit(window), result } });
      return { success: true, result };
    } catch (error) {
      return sendWindowError(reply, error);
    }
  });

  /** `maintenance` of an answer to an accepted request: what holds the job it queued; nothing when the job can run. */
  const waitsFor = (integrationId: string | null | undefined): { maintenance?: MaintenanceHold } => {
    const hold = integrationId ? maintenanceHoldOf(db, integrationId, now()) : null;
    return hold ? { maintenance: hold } : {};
  };

  // --- Database backups ---
  const backupStatus = () => ({
    config: backupService.getConfig(),
    supported: backupService.supported,
    downloadAllowed: db.hasEncryptionKey,
    directory: backupService.directory,
    running: backupService.running,
    lastError: backupService.lastError,
    backups: backupService.list().map(entry => ({ ...entry, downloadable: db.hasEncryptionKey && backupService.secretsEncrypted(path.join(backupService.directory, entry.name)) }))
  });

  fastify.get('/settings/backup', async () => backupStatus());

  fastify.post('/settings/backup', async (req: FastifyRequest) => {
    const { enabled, intervalHours, keep } = req.body as { enabled: boolean; intervalHours: number; keep: number };
    auditDetails(req, { summary: { enabled, intervalHours, keep } });
    backupService.saveConfig(req.body as { enabled: boolean; intervalHours: number; keep: number });
    return backupStatus();
  });

  fastify.post('/backups', async (req: FastifyRequest, reply: FastifyReply) => {
    if (!backupService.supported) return reply.code(400).send({ error: 'Backups are not supported for an in-memory database' });
    try {
      const backup = await backupService.create();
      auditDetails(req, { resourceId: backup.name });
      return reply.code(201).send({ backup });
    } catch (err: any) {
      if (err instanceof BackupInProgressError) return reply.code(409).send({ error: err.message });
      return reply.code(500).send({ error: classifySyncError(err).sanitizedMessage });
    }
  });

  fastify.get<{ Params: { name: string } }>('/backups/:name/download', async (req, reply) => {
    if (!db.hasEncryptionKey) return reply.code(403).send({ error: 'Set SETTINGS_ENCRYPTION_KEY to allow backup downloads' });
    const file = backupService.resolve(req.params.name);
    if (!file) return reply.code(404).send({ error: 'Backup not found' });
    if (!backupService.secretsEncrypted(file)) {
      return reply.code(403).send({ error: 'This backup was made without SETTINGS_ENCRYPTION_KEY and contains plaintext credentials' });
    }
    return reply.header('Content-Disposition', `attachment; filename="${req.params.name}"`)
      .type('application/vnd.sqlite3').send(fs.createReadStream(file));
  });

  /** Audit summary of a destination write: name, channel, enabled and routing. Never a secret. */
  const notificationAudit = (body: Pick<NotificationConfig, 'channel' | 'enabled' | 'integrationIds' | 'includeSystemAlerts'> & { name?: string }) => ({
    name: body.name, channel: body.channel, enabled: body.enabled, integrationIds: body.integrationIds, includeSystemAlerts: body.includeSystemAlerts
  });

  /**
   * Each secret of a destination as the write stored it, compared with the stored destination before: `set`, `replaced`,
   * `kept` or `cleared` (absent when it had none and has none). Taken from the stored values, not the request, so a
   * secret the channel ignores or drops is never reported as set or kept. Never the value.
   */
  const notificationSecretsAudit = (before: NotificationConfig | null, after: NotificationConfig | null) => Object.fromEntries(
    (['webhookUrl', 'apiKey', 'signingSecret'] as const).flatMap(key => {
      const previous = before?.[key] || '';
      const next = after?.[key] || '';
      const state = next ? (!previous ? 'set' : next === previous ? 'kept' : 'replaced') : previous ? 'cleared' : null;
      return state ? [[key, state]] : [];
    }));

  fastify.get('/notifications', async () => {
    const unreadable = db.notificationsReadError();
    if (unreadable) return { notifications: [], unreadable: true, error: unreadable.message };
    return { notifications: db.getNotifications().map(safeNotification) };
  });

  // Saved destinations that cannot be read are replaced with none, so new ones can be added without the key.
  fastify.post('/notifications/discard', async (_req, reply) => {
    if (!db.discardUnreadableNotifications()) return reply.code(409).send({ error: 'Alert destinations can be read; delete them one at a time' });
    alertService.refreshDestinations();
    return { success: true };
  });

  fastify.get<{ Params: { id: string } }>('/notifications/:id', readableNotifications, async (req, reply) => {
    const notification = db.getNotification(req.params.id);
    if (!notification) return reply.code(404).send({ error: 'Notification not found' });
    return safeNotification(notification);
  });

  fastify.post('/notifications', readableNotifications, async (req, reply) => {
    const { apiKey, opsgenieRegion, signingSecret, ...body } = req.body as NotificationConfig & { name: string };
    auditDetails(req, { summary: notificationAudit(body) });
    if (body.channel === 'OPSGENIE') {
      if (!apiKey) return reply.code(400).send({ error: 'Opsgenie API key is required' });
      const notification = db.createNotification({ ...body, webhookUrl: '', apiKey, opsgenieRegion: opsgenieRegion ?? 'US' });
      alertService.refreshDestinations();
      auditDetails(req, { resourceId: notification.id, summary: notificationSecretsAudit(null, notification) });
      return reply.code(201).send(safeNotification(notification));
    }
    if (!body.webhookUrl) return reply.code(400).send({ error: 'Webhook URL is required' });
    // Only a generic webhook is signed: no other channel ever stores the secret.
    const notification = db.createNotification({ ...body, ...(body.channel === 'GENERIC_WEBHOOK' && signingSecret && { signingSecret }) });
    alertService.refreshDestinations();
    auditDetails(req, { resourceId: notification.id, summary: notificationSecretsAudit(null, notification) });
    return reply.code(201).send(safeNotification(notification));
  });

  fastify.put<{ Params: { id: string } }>('/notifications/:id', readableNotifications, async (req, reply) => {
    const existing = db.getNotification(req.params.id);
    if (!existing) return reply.code(404).send({ error: 'Notification not found' });
    const { apiKey, opsgenieRegion, signingSecret, ...body } = req.body as NotificationConfig & { name: string };
    // PUT replaces the record, but routing left out of the body stays as stored: a client that does not know the
    // fields (a dashboard loaded before the upgrade, a script) must not widen a destination to every rule.
    body.integrationIds ??= existing.integrationIds;
    body.includeSystemAlerts ??= existing.includeSystemAlerts;
    auditDetails(req, { summary: notificationAudit(body) });
    let update: NotificationConfig & { name: string };
    if (body.channel === 'OPSGENIE') {
      // A blank key keeps the stored one, but only from an Opsgenie destination: a type change never carries a secret over.
      const key = apiKey || (existing.channel === 'OPSGENIE' ? existing.apiKey : '') || '';
      if (!key) return reply.code(400).send({ error: 'Opsgenie API key is required' });
      update = { ...body, webhookUrl: '', apiKey: key, opsgenieRegion: opsgenieRegion ?? existing.opsgenieRegion ?? 'US' };
    } else {
      // Likewise a blank URL keeps the stored one only for the same channel: a Teams connector URL saved as a
      // Teams Workflows destination would look migrated while alerts still go to the retiring connector.
      const url = body.webhookUrl || (existing.channel === body.channel ? existing.webhookUrl : '');
      if (!url) return reply.code(400).send({ error: 'Webhook URL is required' });
      // A blank signing secret keeps the stored one, which only a generic webhook has; any other channel drops it.
      const secret = body.channel === 'GENERIC_WEBHOOK' ? signingSecret || (existing.channel === 'GENERIC_WEBHOOK' ? existing.signingSecret : '') : '';
      update = { ...body, webhookUrl: url, ...(secret && { signingSecret: secret }) };
    }
    const notification = db.updateNotification(existing.id, update) as AlertNotification;
    alertService.refreshDestinations();
    auditDetails(req, { summary: notificationSecretsAudit(existing, notification) });
    return safeNotification(notification);
  });

  fastify.delete<{ Params: { id: string } }>('/notifications/:id', readableNotifications, async (req, reply) => {
    if (!db.deleteNotification(req.params.id)) return reply.code(404).send({ error: 'Notification not found' });
    alertService.refreshDestinations();
    return { success: true };
  });

  fastify.post<{ Params: { id: string } }>('/notifications/:id/test', readableNotifications, async (req, reply) => {
    if (!db.getNotification(req.params.id)) return reply.code(404).send({ error: 'Notification not found' });
    return alertService.sendTestAlert(req.params.id);
  });

  fastify.post('/notifications/test', readableNotifications, async () => {
    const result = await alertService.sendTestAlert();
    return result;
  });

  // --- Dynamic Live Metadata for Wizard ---
  /**
   * The connection with this id when it is of `type`. Replies itself otherwise: 400 when it is missing or of the wrong
   * type, 409 with the fixed reason when it cannot be read (never the decrypt or parse text, Project Pitfalls §25).
   */
  const connectionOfType = (connectionId: string, reply: FastifyReply, type: Connection['type']): Connection | null => {
    let connection: Connection | null;
    try {
      connection = db.getConnection(connectionId);
    } catch (error) {
      if (!(error instanceof ConnectionUnreadableError)) throw error;
      if (error.connectionType === type) { reply.code(409).send({ error: error.message }); return null; }
      connection = null;
    }
    if (connection?.type !== type) {
      reply.code(400).send({ error: `connectionId does not refer to a ${type === 'jira' ? 'Jira' : 'Freshworks'} connection` });
      return null;
    }
    return connection;
  };

  /** The Jira or Freshworks credentials named by `?connectionId=`; replies itself when they cannot be used (see connectionOfType). */
  const metadataConnection = (req: FastifyRequest, reply: FastifyReply, type: Connection['type']): Connection | null => {
    const query = z.object({ connectionId: text }).safeParse(req.query);
    if (!query.success) { reply.code(400).send({ error: 'connectionId query parameter is required' }); return null; }
    return connectionOfType(query.data.connectionId, reply, type);
  };

  /**
   * A failed metadata request answers 500. A provider rate limit also pauses the connection's site and parks its jobs,
   * as a sync request would: the route shares the sync's paced client, whose 429 ends a Freshworks budget hold (§20, §33).
   * `retryAfterSec` then says when the site can be asked again, also when the read stopped because it was already limited.
   */
  const metadataFailure = (reply: FastifyReply, err: unknown, connectionId: string) => {
    const classified = classifySyncError(err);
    if (classified.category === 'RATE_LIMIT' && opts.rateLimitPause) {
      applyRateLimit(opts.rateLimitPause, db, rateLimitedConnections(err, [connectionId]), classified.retryDelaySec ?? 60);
    }
    const waitMs = classified.category === 'RATE_LIMIT' || err instanceof SiteRateLimitedError ? opts.rateLimitPause?.remainingMs(connectionId) ?? 0 : 0;
    return reply.code(500).send({ error: classified.sanitizedMessage, ...(waitMs > 0 ? { retryAfterSec: Math.ceil(waitMs / 1000) } : {}) });
  };

  fastify.get('/jira/projects', async (req, reply) => {
    const connection = metadataConnection(req, reply, 'jira');
    if (connection?.type !== 'jira') return;
    const client = syncEngine.jiraClientFor(connection.id, connection.config);
    try {
      const { items: projects, truncated } = await client.getAllProjects();
      return { projects, truncated };
    } catch (err: any) {
      return metadataFailure(reply, err, connection.id);
    }
  });

  fastify.get('/jira/issuetypes', async (req, reply) => {
    const connection = metadataConnection(req, reply, 'jira');
    if (connection?.type !== 'jira') return;
    const client = syncEngine.jiraClientFor(connection.id, connection.config);
    try {
      const issueTypes = await client.getAllIssueTypes();
      return { issueTypes };
    } catch (err: any) {
      return metadataFailure(reply, err, connection.id);
    }
  });

  fastify.get('/jira/statuses', async (req, reply) => {
    const connection = metadataConnection(req, reply, 'jira');
    if (connection?.type !== 'jira') return;
    const client = syncEngine.jiraClientFor(connection.id, connection.config);
    try {
      const statuses = await client.getAllStatuses();
      return { statuses };
    } catch (err: any) {
      return metadataFailure(reply, err, connection.id);
    }
  });

  fastify.get('/jira/priorities', async (req, reply) => {
    const connection = metadataConnection(req, reply, 'jira');
    if (connection?.type !== 'jira') return;
    const client = syncEngine.jiraClientFor(connection.id, connection.config);
    try {
      const priorities = await client.getAllPriorities();
      return { priorities };
    } catch (err: any) {
      return metadataFailure(reply, err, connection.id);
    }
  });

  fastify.get('/jira/project/:key/details', async (req: FastifyRequest<{ Params: { key: string } }>, reply) => {
    const connection = metadataConnection(req, reply, 'jira');
    if (connection?.type !== 'jira') return;
    const client = syncEngine.jiraClientFor(connection.id, connection.config);
    try {
      const [meta, users] = await Promise.all([
        client.getProjectFieldsAndStatuses(req.params.key),
        client.getAssignableUsers(req.params.key)
      ]);

      const projectStatuses = collectProjectStatuses(meta);

      return {
        ...meta,
        issueTypes: meta.issueTypes || meta.project?.issueTypes || [],
        projectStatuses,
        priorities: meta.priorities || [],
        assignableUsers: users,
        // getAssignableUsers reads one page; a full page may have more behind it (Project Pitfalls §33).
        assignableUsersTruncated: users.length >= ASSIGNABLE_USERS_PAGE
      };
    } catch (err: any) {
      return metadataFailure(reply, err, connection.id);
    }
  });

  // Fields of the issue type's create screen, so the wizard can warn about required fields a Freshworks -> Jira create leaves empty.
  fastify.get('/jira/createmeta', async (req, reply) => {
    const connection = metadataConnection(req, reply, 'jira');
    if (connection?.type !== 'jira') return;
    const query = z.object({ projectKey: text, issueType: text }).safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: 'projectKey and issueType query parameters are required' });
    const { projectKey, issueType: issueTypeName } = query.data;
    const client = syncEngine.jiraClientFor(connection.id, connection.config);
    try {
      const issueType = projectIssueType(await client.getProjectFieldsAndStatuses(projectKey), issueTypeName);
      if (!issueType) return reply.code(400).send({ error: `Issue type "${issueTypeName}" is not available in project ${projectKey}` });
      const { items, truncated } = await client.getCreateMetaFields(projectKey, String(issueType.id));
      const result: JiraCreateMetaResult = { issueTypeId: String(issueType.id), truncated, fields: items.map(({ allowedValues, ...field }) => {
        const options = allowedValueLabels(allowedValues);
        return options.length ? { ...field, options } : field;
      }) };
      return result;
    } catch (err: any) {
      return metadataFailure(reply, err, connection.id);
    }
  });

  // Read-only check of the rule's Jira JQL filter, scoped like polling. Invalid JQL is an answer (valid: false), not an
  // error; any other failure (authentication, outage) stays a 500 so a bad token never reads as invalid JQL.
  fastify.post('/jira/jql/test', async (req, reply) => {
    const body = req.body as { connectionId: string; jql: string; projectKey?: string; issueType?: string };
    const connection = connectionOfType(body.connectionId, reply, 'jira');
    if (connection?.type !== 'jira') return;
    const jql = scopedTestJql(body.jql, body.projectKey, body.issueType);
    // Only an ORDER BY: the filter selects nothing by itself, so nothing is sent (the scope alone would match every issue).
    if (jql === null) {
      const result: JqlTestResult = { valid: false, jql: '', count: null, sampleKeys: [],
        error: 'The JQL has only an ORDER BY clause, so it selects no issues by itself; add a condition or clear the filter' };
      return result;
    }
    const client = syncEngine.jiraClientFor(connection.id, connection.config);
    try {
      const [count, sample] = await Promise.all([client.countIssues(jql), client.searchIssues(jql, 0, 5, ['summary'], undefined, false)]);
      const result: JqlTestResult = { valid: true, jql, count, sampleKeys: sample.issues.slice(0, 5).map(issue => issue.key), error: null };
      return result;
    } catch (err: any) {
      if (err?.response?.status !== 400) return metadataFailure(reply, err, connection.id);
      const result: JqlTestResult = { valid: false, jql, count: null, sampleKeys: [], error: classifySyncError(err).sanitizedMessage };
      return result;
    }
  });

  fastify.get('/fresh/metadata', async (req, reply) => {
    const connection = metadataConnection(req, reply, 'fresh');
    if (connection?.type !== 'fresh') return;
    // The Freshservice workspace whose fields and groups are read; the primary one without it.
    const query = z.object({ workspaceId: optionalId }).safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: 'workspaceId must be a positive integer' });
    const { workspaceId } = query.data;
    const client = syncEngine.freshClientFor(connection.id, connection.config);
    try {
      const [fields, agents, departments, groups, companies, workspaces] = await Promise.all([
        client.getTicketFields(workspaceId),
        client.getAgents(),
        client.getDepartments(),
        client.getGroups(workspaceId),
        client.getCompanies(),
        client.getWorkspaces()
      ]);
      // The catalogues that stopped at the page cap (Project Pitfalls §33).
      const truncated = Object.entries({ agents, departments, groups, companies, workspaces }).filter(([, list]) => list.truncated).map(([name]) => name);
      return { fields: fields.map((field: any) => ({ ...field, custom: isFreshCustom(field) })), agents: agents.items, departments: departments.items, groups: groups.items, companies: companies.items, workspaces: workspaces.items,
        products: connection.config.platform === 'freshdesk' ? freshProductChoices(fields) : [], statuses: freshStatusChoices(fields),
        fieldOptions: freshFieldOptions(fields), truncated };
    } catch (err: any) {
      return metadataFailure(reply, err, connection.id);
    }
  });

  // --- Integrations ---
  fastify.get('/integrations', async () => {
    // Rows whose configuration cannot be parsed are listed apart (`invalid`), only to be deleted.
    const { rules: integrations, invalid } = db.listIntegrations();
    // Per-rule counts beside the rules, never on them: the dashboard posts a rule row back as it is.
    const counts = db.countWorkByIntegration();
    const versions = db.currentRuleVersions();
    const summary = Object.fromEntries([...integrations, ...invalid].map(rule => [rule.id,
      { ...counts.get(rule.id) ?? { links: 0, pendingJobs: 0, failedJobs: 0 }, currentVersion: versions.get(rule.id) ?? null }]));
    // Folders and each rule's folder and tags, beside the rules for the same reason (JFSHD-179).
    const response: IntegrationListResponse = { integrations, summary, invalid, folders: db.listRuleFolders(),
      organization: Object.fromEntries(db.listRuleOrganization()) };
    return response;
  });

  fastify.get('/integrations/templates', async () => ({ templates: RULE_TEMPLATES }));

  fastify.post('/integrations/auto-map', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = req.body as { jiraConnectionId: string; freshConnectionId: string; jiraProjectKey: string; jiraIssueType: string; direction: IntegrationRule['direction']; freshWorkspaceId?: number };
    const jira = db.getConnection(body.jiraConnectionId);
    if (jira?.type !== 'jira') return reply.code(400).send({ error: 'jiraConnectionId does not refer to a Jira connection' });
    const fresh = db.getConnection(body.freshConnectionId);
    if (fresh?.type !== 'fresh') return reply.code(400).send({ error: 'freshConnectionId does not refer to a Freshworks connection' });
    const jiraClient = new JiraClient(jira.config);
    const freshClient = new FreshClient(fresh.config);
    try {
      const meta = await jiraClient.getProjectFieldsAndStatuses(body.jiraProjectKey);
      const issueType = projectIssueType(meta, body.jiraIssueType);
      if (!issueType) return reply.code(400).send({ error: `Issue type "${body.jiraIssueType}" is not available in project ${body.jiraProjectKey}` });
      const [createMeta, freshFields] = await Promise.all([
        jiraClient.getCreateMetaFields(body.jiraProjectKey, String(issueType.id)),
        freshClient.getTicketFields(body.freshWorkspaceId)
      ]);
      const fields = suggestFieldMappings(createMeta.items, freshFields, body.direction);
      const statuses = suggestStatusMappings(collectProjectStatuses(meta), freshStatusChoices(freshFields));
      return {
        fieldMappings: fields.mappings,
        statusMappings: statuses.mappings,
        priorityMappings: suggestPriorityMappings(meta.priorities || []),
        skipped: [...fields.skipped, ...statuses.skipped]
      };
    } catch (err: any) {
      return reply.code(500).send({ error: classifySyncError(err).sanitizedMessage });
    }
  });

  const exportHeaders = (reply: FastifyReply, filename: string) =>
    reply.header('Content-Disposition', `attachment; filename="${filename}"`);

  /** Connection id → name, for the export to name a rule's connections (plain columns: nothing is decrypted). */
  const connectionNames = () => new Map(db.getConnectionSummaries().map(connection => [connection.id, connection.name]));

  /** Rule id → folder (by name: ids are instance-specific) and tags, for the export (JFSHD-179). */
  const exportedOrganization = (): Map<string, ExportedRuleOrganization> => {
    const folderNames = new Map(db.listRuleFolders().map(folder => [folder.id, folder.name]));
    return new Map([...db.listRuleOrganization()].map(([id, organization]) =>
      [id, { folder: organization.folderId ? folderNames.get(organization.folderId) ?? null : null, tags: organization.tags }]));
  };

  /** Sets a rule's folder (by name; created when no folder has the name) and tags as a file names them (JFSHD-179). */
  const setNamedOrganization = (integrationId: string, organization: ExportedRuleOrganization) =>
    db.setRuleOrganization(integrationId, { folderId: organization.folder ? db.ensureRuleFolder(organization.folder).id : null, tags: organization.tags });

  fastify.get('/integrations/export', async (_req: FastifyRequest, reply: FastifyReply) => {
    exportHeaders(reply, `sync-hub-integrations-${new Date().toISOString().slice(0, 10)}.json`);
    return exportIntegrations(db.getAllIntegrations(), connectionNames(), new Date(), exportedOrganization());
  });

  fastify.get('/integrations/:id/export', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const rule = db.getIntegration(req.params.id);
    if (!rule) return reply.code(404).send({ error: 'Integration not found' });
    const slug = rule.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/g, '') || 'rule';
    exportHeaders(reply, `sync-hub-integration-${slug}-${new Date().toISOString().slice(0, 10)}.json`);
    return exportIntegrations([rule], connectionNames(), new Date(), exportedOrganization());
  });

  fastify.post('/integrations/import', async (req: FastifyRequest, reply: FastifyReply) => {
    let items;
    try { items = parseIntegrationExport(req.body, importItemSchema); }
    catch (err: any) { return reply.code(400).send({ error: err.message }); }
    const duplicate = duplicateSlug(items);
    if (duplicate) return reply.code(400).send({ error: duplicateSlugError(duplicate) });
    // Import always creates rules, so a slug a stored rule has is refused: apply updates that rule instead.
    for (const item of items) {
      const holder = item.slug ? db.findIntegrationBySlug(item.slug) : null;
      if (holder) {
        return reply.code(409).send({ error: `${slugTakenError(item.slug!, holder.name)}; import creates new rules, so apply the file (POST /api/integrations/apply) to update it` });
      }
    }
    // Everything is validated before the first save, so a bad item never leaves a partial import.
    const stamp = new Date().toISOString();
    // Connections are instance-specific: imported rules start unassigned.
    const rules = items.map(({ organization: _organization, ...item }) => ({
      ...buildIntegrationRule({ ...item, enabled: false }, null),
      id: crypto.randomUUID(), enabled: false, jiraConnectionId: null, freshConnectionId: null, createdAt: stamp, updatedAt: stamp
    }));
    const actor = actorOf(req);
    db.runInTransaction(() => {
      for (const [index, rule] of rules.entries()) {
        db.saveIntegration(rule, { actor, kind: 'IMPORT' });
        // A file without `organization` (an older export) imports the rule without folder and tags.
        const organization = items[index].organization;
        if (organization) setNamedOrganization(rule.id, organization);
      }
    });
    auditDetails(req, { summary: { count: rules.length, integrationIds: rules.map(rule => rule.id) } });
    return { success: true, count: rules.length, integrations: rules };
  });

  fastify.get('/integrations/:id', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const rule = db.getIntegration(req.params.id);
    if (!rule) return reply.code(404).send({ error: 'Integration not found' });
    return rule;
  });

  type SaveRefusal = { status: number; error: string };
  type SaveRuleResult = { ok: true; rule: IntegrationRule; version: number | null; recorded: RecordedRevision | null } | ({ ok: false } & SaveRefusal);
  /**
   * The guards of `saveRule`, which reads only: why the rule cannot be saved over `existing` (null for a new rule), or
   * null when it can. A declarative apply's dry run asks it without saving.
   */
  const ruleSaveRefusal = (rule: IntegrationRule, existing: IntegrationRule | null): SaveRefusal | null => {
    // Types come from the rows: a connection whose configuration cannot be read is still a connection of its type.
    const typeError = connectionTypeError(db, rule);
    if (typeError) return { status: 400, error: typeError };
    if (rule.slug) {
      const holder = db.findIntegrationBySlug(rule.slug);
      if (holder && holder.id !== rule.id) return { status: 409, error: slugTakenError(rule.slug, holder.name) };
    }
    if (rule.enabled && (!rule.jiraConnectionId || !rule.freshConnectionId)) {
      return { status: 400, error: 'An enabled integration requires both a Jira connection and a Freshworks connection' };
    }
    if (rule.onRemoteDelete === 'CLOSE_COUNTERPART') {
      if (rule.direction !== 'FRESH_TO_JIRA' && !rule.remoteDeleteClose?.freshStatus) return { status: 400, error: 'Closing the other record needs a Freshworks status for the ticket of a deleted Jira issue' };
      if (rule.direction !== 'JIRA_TO_FRESH' && !rule.remoteDeleteClose?.jiraStatus) return { status: 400, error: 'Closing the other record needs a Jira status for the issue of a deleted ticket' };
    }
    // Polling would rediscover, and duplicate, the pairs the reconcile has not linked yet.
    if (rule.enabled && db.hasRunningReconcile(rule.id)) return { status: 409, error: RECONCILE_RUNNING_ERROR };
    // Link identity is scoped by connection, so a rule with links cannot move to other connections.
    // Assigning connections to a rule that has none (links from before connections existed) is allowed.
    if (existing) {
      const changes = (before: string | null | undefined, after: string | null | undefined) => (before || null) !== (after || null);
      const connectionsChanged = changes(existing.jiraConnectionId, rule.jiraConnectionId) || changes(existing.freshConnectionId, rule.freshConnectionId);
      // A first assignment (nothing set before on the side that changes) is not a move away from a connection.
      const connectionsMoved = Boolean(existing.jiraConnectionId && changes(existing.jiraConnectionId, rule.jiraConnectionId)) ||
        Boolean(existing.freshConnectionId && changes(existing.freshConnectionId, rule.freshConnectionId));
      if (connectionsChanged) {
        if (connectionsMoved && db.integrationHasLinks(existing.id)) {
          return { status: 409, error: 'The connections of an integration with links cannot be changed; delete its links or the integration first' };
        }
        if (db.integrationIsBusy(existing.id)) {
          return { status: 409, error: 'The connections of an integration cannot be changed while a sync job or historical migration for it is running; try again when it finishes' };
        }
        if (connectionsMoved && db.integrationHasOpenCreationIntents(existing.id)) {
          return { status: 409, error: 'The connections of an integration with unresolved creation intents cannot be changed; resolve or reject them first' };
        }
      }
    }

    // A disabled rule can be saved (and so disabled) while a connection of it cannot be read; an enabled rule cannot.
    let freshConfig: FreshConfig | null = null;
    if (rule.enabled) {
      try {
        db.getConnection(rule.jiraConnectionId!);
        freshConfig = db.getFreshConnectionConfig(rule.freshConnectionId!);
      } catch (error) {
        if (error instanceof ConnectionUnreadableError) return { status: 409, error: `The rule cannot be saved enabled: ${error.message}` };
        throw error;
      }
    }
    if (freshConfig) {
      try {
        assertFreshRuleOptionsSupported(freshConfig.platform, rule);
        if (rule.direction !== 'FRESH_TO_JIRA') assertFreshTicketTypeCanCreate(freshConfig.platform, rule.freshTicketType);
      } catch (error: any) { return { status: 400, error: error.message }; }
    }
    return null;
  };

  /**
   * The one write path of a rule (POST /integrations, a rollback and a declarative apply): the guards
   * (`ruleSaveRefusal`), the mapping baselines of the stored rule (before it changes), then the save, which records the
   * revision. Synchronous: no other request can run between the guards and the write. `version` is the recorded
   * revision, or the current one when the save changed nothing.
   */
  const saveRule = (rule: IntegrationRule, existing: IntegrationRule | null, revision: RevisionContext): SaveRuleResult => {
    const refusal = ruleSaveRefusal(rule, existing);
    if (refusal) return { ok: false, ...refusal };
    // Legacy links get the signatures of the rule as stored now, so the change is replayed on them (never the new rule's).
    if (existing) syncEngine.initializeMappingSignatures?.(existing.id);
    try {
      const recorded = db.saveIntegration(rule, revision);
      return { ok: true, rule, version: recorded?.version ?? db.currentRuleVersion(rule.id), recorded };
    } catch (error) {
      if (error instanceof LegacyLinkConflictError) return { ok: false, status: 409, error: error.message };
      throw error;
    }
  };

  /**
   * Audit summary of a rule save: its name, the revision it recorded (`revision`; the current one with `unchanged` when
   * it recorded none) and the settings it changed (labels only).
   */
  const ruleSaveAudit = (result: Extract<SaveRuleResult, { ok: true }>) => ({
    name: result.rule.name, revision: result.version, ...(result.recorded
      ? { kind: result.recorded.kind, changed: result.recorded.changes.map(change => change.label) }
      : { unchanged: true })
  });

  /** The labels of what changes between two folder-and-tags states of a rule (for audit summaries). */
  const organizationChangeLabels = (before: RuleOrganization, after: RuleOrganization): string[] => [
    ...(before.folderId !== after.folderId ? ['Folder'] : []),
    ...(before.tags.join('\n') !== after.tags.join('\n') ? ['Rule tags'] : [])
  ];
  const NO_ORGANIZATION: RuleOrganization = { folderId: null, tags: [] };

  fastify.post('/integrations', async (req: FastifyRequest, reply: FastifyReply) => {
    // The note belongs to the revision, and the folder and tags beside the rule: never to the rule.
    const { changeNote, organization, ...body } = req.body as Partial<IntegrationRule> & { changeNote?: string; organization?: RuleOrganization };
    if (!body.jiraProjectKey || !body.jiraIssueType) {
      return reply.code(400).send({ error: 'jiraProjectKey and jiraIssueType are required' });
    }

    const existing = body.id ? db.getIntegration(body.id) : null;
    const rule = buildIntegrationRule(body as Parameters<typeof buildIntegrationRule>[0], existing);
    auditDetails(req, { resourceId: rule.id });
    if (organization?.folderId && !db.getRuleFolder(organization.folderId)) return reply.code(409).send({ error: new RuleFolderNotFoundError().message });
    const organizationBefore = db.getRuleOrganization(rule.id) ?? NO_ORGANIZATION;
    // One transaction: the folder and tags are written with the rule or not at all.
    const result = db.runInTransaction(() => {
      const saved = saveRule(rule, existing, { actor: actorOf(req), note: changeNote ?? null });
      if (saved.ok && organization) db.setRuleOrganization(rule.id, organization);
      return saved;
    });
    if (!result.ok) return reply.code(result.status).send({ error: result.error });
    const organizationChanged = organization ? organizationChangeLabels(organizationBefore, organization) : [];
    auditDetails(req, { summary: { ...ruleSaveAudit(result), ...(organizationChanged.length ? { organizationChanged } : {}) } });
    return { success: true, integration: result.rule };
  });

  /**
   * Sets a rule's folder and tags (JFSHD-179). Organization only: the rule's configuration, revisions, `updated_at`,
   * jobs, checkpoints and links stay as they are, so none of the save guards applies (an unreadable rule row can be
   * filed too). Writes nothing to Jira or Freshworks.
   */
  fastify.put<{ Params: { id: string } }>('/integrations/:id/organization', async (req, reply) => {
    const organization = req.body as RuleOrganization;
    const before = db.getRuleOrganization(req.params.id);
    if (!before) return reply.code(404).send({ error: 'Integration not found' });
    try {
      db.setRuleOrganization(req.params.id, organization);
    } catch (error) {
      if (error instanceof RuleFolderNotFoundError) return reply.code(409).send({ error: error.message });
      throw error;
    }
    const changed = organizationChangeLabels(before, organization);
    auditDetails(req, { summary: changed.length ? { changed } : { unchanged: true } });
    return { success: true, organization: db.getRuleOrganization(req.params.id)! };
  });

  // --- Rule folders (JFSHD-179): organization of the Sync rules page only; never read by the sync ---
  fastify.post('/rule-folders', async (req: FastifyRequest, reply: FastifyReply) => {
    const { name } = req.body as { name: string };
    try {
      const folder = db.createRuleFolder(name);
      auditDetails(req, { resourceId: folder.id, summary: { name: folder.name } });
      return reply.code(201).send({ success: true, folder });
    } catch (error) {
      if (error instanceof RuleFolderNameTakenError) return reply.code(409).send({ error: error.message });
      throw error;
    }
  });

  /** Renames a folder; its rules stay in it. */
  fastify.put<{ Params: { id: string } }>('/rule-folders/:id', async (req, reply) => {
    const { name } = req.body as { name: string };
    const previous = db.getRuleFolder(req.params.id);
    if (!previous) return reply.code(404).send({ error: 'Folder not found' });
    try {
      const folder = db.renameRuleFolder(req.params.id, name)!;
      auditDetails(req, { summary: { name: folder.name, previousName: previous.name } });
      return { success: true, folder };
    } catch (error) {
      if (error instanceof RuleFolderNameTakenError) return reply.code(409).send({ error: error.message });
      throw error;
    }
  });

  /** Deletes a folder; its rules move to No folder and keep everything else (settings, tags, links, history, on/off state). */
  fastify.delete<{ Params: { id: string } }>('/rule-folders/:id', async (req, reply) => {
    const folder = db.getRuleFolder(req.params.id);
    const result = folder ? db.deleteRuleFolder(folder.id) : null;
    if (!folder || !result) return reply.code(404).send({ error: 'Folder not found' });
    auditDetails(req, { summary: { name: folder.name, rulesMoved: result.rulesMoved } });
    return { success: true, rulesMoved: result.rulesMoved };
  });

  /**
   * A rule of an apply file as apply builds it, with the stored rule it replaces (null when apply creates it).
   * `organization` is the file's folder and tags (null when the file has none for the rule: the stored ones stay), and
   * `configChanged` whether the rule itself is written (a create, or a changed setting).
   */
  type ApplyEntry = { item: IntegrationApplyItem; rule: IntegrationRule; existing: IntegrationRule | null;
    organization: ExportedRuleOrganization | null; configChanged: boolean };

  /**
   * The plan of a declarative apply (JFSHD-165), shared by its dry run; reads only. Each rule of the file is built from
   * the file alone, as a rollback builds one (`buildIntegrationRule(item, null)`: a setting the file does not have takes
   * its default, never the stored value), and matched with the stored rule of its slug, whose id, `createdAt` and on/off
   * state it keeps, and its connections unless the file names others (by connection name). A new rule starts disabled.
   * A rule that would change gets the save guards of `saveRule`; a refusal is the item's `error`.
   */
  const planApply = (body: unknown): { ok: true; entries: ApplyEntry[] } | { ok: false; error: string } => {
    let items: Array<ExportedIntegration & { slug: string }>;
    try { items = parseIntegrationExport(body, applyItemSchema) as Array<ExportedIntegration & { slug: string }>; }
    catch (err: any) { return { ok: false, error: err.message }; }
    const duplicate = duplicateSlug(items);
    if (duplicate) return { ok: false, error: duplicateSlugError(duplicate) };
    const connections = db.getConnectionSummaries();
    const connectionNamed = (type: Connection['type'], name: string): { id: string } | { error: string } => {
      const label = type === 'jira' ? 'Jira' : 'Freshworks';
      const matches = connections.filter(connection => connection.type === type && connection.name === name);
      if (matches.length === 1) return { id: matches[0].id };
      return { error: matches.length ? `${matches.length} ${label} connections are named "${name}"; give them distinct names` : `No ${label} connection is named "${name}"` };
    };
    const folderNames = new Map(db.listRuleFolders().map(folder => [folder.id, folder.name]));
    const entries = items.map(({ jiraConnectionName, freshConnectionName, organization: fileOrganization, ...settings }): ApplyEntry => {
      const slug = settings.slug;
      const holder = db.findIntegrationBySlug(slug);
      let existing: IntegrationRule | null = null;
      let error: string | undefined;
      if (holder) {
        try { existing = db.getIntegration(holder.id); }
        // Fixed text: the parse error would quote the stored row (Project Pitfalls §25).
        catch { error = 'The stored configuration of the integration rule with this slug cannot be read, so it cannot be updated; delete that rule first'; }
      }
      const connectionIds = { jira: existing?.jiraConnectionId ?? null, fresh: existing?.freshConnectionId ?? null };
      for (const [type, name] of [['jira', jiraConnectionName], ['fresh', freshConnectionName]] as const) {
        if (!name) continue;
        const match = connectionNamed(type, name);
        if ('error' in match) error ??= match.error;
        else connectionIds[type] = match.id;
      }
      const built = buildIntegrationRule({ ...settings, id: holder?.id, enabled: existing?.enabled ?? false,
        jiraConnectionId: connectionIds.jira, freshConnectionId: connectionIds.fresh }, null);
      const rule = existing ? { ...built, createdAt: existing.createdAt } : built;
      // Compared after normalisation, as the save that records the revision compares it.
      const changes = existing ? diffRuleSnapshots(existing, rule) : [];
      // Folder and tags (JFSHD-179) are set as the file has them; a file without `organization` (an older export) keeps
      // the stored ones. A folder is matched by name without regard to case, so only another folder is a change.
      const organization = fileOrganization ?? null;
      const stored = holder ? db.getRuleOrganization(holder.id) : null;
      const organizationChanged = organization && stored ? organizationChanges(
        { folder: stored.folderId ? folderNames.get(stored.folderId) ?? null : null, tags: stored.tags } satisfies NamedRuleOrganization,
        { folder: organization.folder ? db.findRuleFolderByName(organization.folder)?.name ?? organization.folder : null, tags: organization.tags }) : [];
      const action = !holder ? 'create' : existing && changes.length === 0 && organizationChanged.length === 0 ? 'unchanged' : 'update';
      const configChanged = !holder || changes.length > 0;
      // Only a rule write gets the save guards: a change of folder or tags alone writes no rule.
      if (!error && action !== 'unchanged' && configChanged) error = ruleSaveRefusal(rule, existing)?.error;
      return { item: { slug, name: rule.name, action, integrationId: holder?.id ?? null, changes: [...changes, ...organizationChanged],
        ...(error ? { error } : {}) }, rule, existing, organization, configChanged };
    });
    return { ok: true, entries };
  };

  const applySummary = (items: IntegrationApplyItem[]): IntegrationApplyResponse['summary'] => ({
    create: items.filter(item => item.action === 'create').length,
    update: items.filter(item => item.action === 'update').length,
    unchanged: items.filter(item => item.action === 'unchanged').length
  });

  /** 409 of an apply or dry run with a rule that cannot be applied: every rule's result, the refused ones with `error`. */
  const sendApplyRefusal = (reply: FastifyReply, dryRun: boolean, results: IntegrationApplyItem[]) => {
    const refused = results.filter(item => item.error).length;
    const body: IntegrationApplyResponse = { dryRun, applied: false, summary: applySummary(results), results,
      error: `${refused} of ${results.length} integration rules cannot be applied; nothing was saved` };
    return reply.code(409).send(body);
  };

  /**
   * Declarative apply (config as code, JFSHD-165): creates or updates the rules of an export file by slug, all or
   * nothing, each through `saveRule` with an APPLY revision, in one transaction. Never deletes a rule, never changes
   * on/off state, never writes to Jira or Freshworks.
   */
  fastify.post('/integrations/apply', async (req: FastifyRequest, reply: FastifyReply) => {
    const plan = planApply(req.body);
    if (!plan.ok) return reply.code(400).send({ error: plan.error });
    const results = plan.entries.map(entry => entry.item);
    auditDetails(req, { summary: { count: results.length, ...applySummary(results) } });
    if (results.some(item => item.error)) {
      auditDetails(req, { summary: { refused: results.filter(item => item.error).map(item => item.slug) } });
      return sendApplyRefusal(reply, false, results);
    }
    const actor = actorOf(req);
    const saved = new Map<IntegrationApplyItem, number | null>();
    try {
      db.runInTransaction(() => {
        for (const { item, rule, existing, organization, configChanged } of plan.entries) {
          if (item.action === 'unchanged') continue;
          if (configChanged) {
            const result = saveRule(rule, existing, { actor, kind: 'APPLY' });
            if (!result.ok) throw new ApplyRefusedError(item.slug, result.error);
            saved.set(item, result.version);
          } else {
            // A change of folder or tags alone: no rule write, no revision.
            saved.set(item, db.currentRuleVersion(rule.id));
          }
          if (organization) setNamedOrganization(rule.id, organization);
        }
      });
    } catch (error) {
      if (!(error instanceof ApplyRefusedError)) throw error;
      const refusedResults = results.map(item => item.slug === error.slug ? { ...item, error: error.message } : item);
      auditDetails(req, { summary: { refused: [error.slug] } });
      return sendApplyRefusal(reply, false, refusedResults);
    }
    const appliedResults = plan.entries.map(({ item, rule }) => saved.has(item) ? { ...item, integrationId: rule.id, version: saved.get(item) ?? null } : item);
    auditDetails(req, { summary: { integrationIds: plan.entries.filter(({ item }) => saved.has(item)).map(({ rule }) => rule.id) } });
    const response: IntegrationApplyResponse = { dryRun: false, applied: true, summary: applySummary(appliedResults), results: appliedResults };
    return response;
  });

  // The dry run of an apply: the same plan, guards and 409, nothing saved (a read-only POST, never audited).
  fastify.post('/integrations/apply/dry-run', async (req: FastifyRequest, reply: FastifyReply) => {
    const plan = planApply(req.body);
    if (!plan.ok) return reply.code(400).send({ error: plan.error });
    const results = plan.entries.map(entry => entry.item);
    if (results.some(item => item.error)) return sendApplyRefusal(reply, true, results);
    const response: IntegrationApplyResponse = { dryRun: true, applied: false, summary: applySummary(results), results };
    return response;
  });

  fastify.post('/integrations/:id/resync', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    try {
      const result = syncEngine.enqueueResync(req.params.id);
      return reply.code(202).send({ success: true, ...result, ...waitsFor(req.params.id) });
    } catch (err: any) {
      return reply.code(400).send({ error: err.message });
    }
  });

  // Poll Now: the polling scheduler takes the rule's directions on its next look (within about a second when idle).
  // Every gate of scheduled polling still applies, so the request is refused here instead of being held silently.
  fastify.post('/integrations/:id/poll', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const polling = opts.pollingService;
    if (!polling?.accepting) return reply.code(503).send({ error: 'Polling is not running' });
    const rule = db.getIntegration(req.params.id);
    if (!rule) return reply.code(404).send({ error: 'Integration not found' });
    const maintenance = maintenanceHoldOf(db, rule.id, now());
    if (maintenance) return reply.code(409).send({ error: maintenanceRefusal(db, rule.id, 'polling', now()), maintenance });
    if (!rule.enabled) return reply.code(409).send({ error: 'The integration rule is disabled; enable it before polling' });
    let clients: IntegrationClients | null;
    try {
      clients = syncEngine.getClients(rule.id);
    } catch (error) {
      // Polling records this rule as unreadable and skips it, so the request would never be taken.
      if (error instanceof ConnectionUnreadableError) return reply.code(409).send({ error: error.message });
      throw error;
    }
    if (!clients) return reply.code(409).send({ error: 'Jira and Freshworks connections are required for polling' });
    const schedule = isWithinSchedule(rule, new Date(now()));
    if (!schedule.allowed) {
      return reply.code(409).send({ error: `Outside the operating hours of this rule: ${schedule.reason}`,
        reason: schedule.reason ?? null, nextAvailable: schedule.nextAvailable?.toISOString() ?? null });
    }
    const directions: Array<'JIRA_TO_FRESH' | 'FRESH_TO_JIRA'> = rule.direction === 'BIDIRECTIONAL' ? ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] : [rule.direction];
    const limits = opts.rateLimitPause;
    if (limits) {
      // Each direction reads one provider; a request is refused only when every site it needs is held back.
      const held = directions.map(direction => direction === 'JIRA_TO_FRESH' ? clients.jiraConnectionId : clients.freshConnectionId)
        .filter(connectionId => limits.remainingMs(connectionId) > 0).map(connectionId => limits.until(connectionId));
      if (held.length === directions.length) {
        return reply.code(409).send({ error: 'The Jira or Freshworks site of this rule is rate limited; polling resumes on its own when the limit ends',
          pausedUntil: new Date(Math.min(...held)).toISOString() });
      }
    }
    const { coalesced, running } = polling.requestPoll(rule.id, directions);
    return reply.code(202).send({ success: true, coalesced, running, directions });
  });

  // The last comparison of the rule's settings with the Jira and Freshworks metadata (JFSHD-161); no provider call.
  fastify.get('/integrations/:id/metadata-check', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    if (db.metadataBasis(req.params.id) === null) return reply.code(404).send({ error: 'Integration not found' });
    return metadataChecks.view(req.params.id);
  });

  // Runs it now. It only reads Jira and Freshworks and stores its result; a catalogue that cannot be read is part of the 200 answer.
  fastify.post('/integrations/:id/metadata-check', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    try {
      return await metadataChecks.check(req.params.id);
    } catch (error) {
      if (error instanceof MetadataCheckError) return reply.code(error.statusCode).send({ error: error.message });
      throw error;
    }
  });

  /**
   * Read-only dry run of a rule (saved or draft) on one record: nothing is written locally or remotely. Replies 409 with
   * the fixed reason when a connection cannot be read (Project Pitfalls §25), 400 when there are no clients
   * (`noClients`), the record's direction is not synced or a Jira key is outside the rule's project, 404 when the
   * provider has no such record. `integrationId` replaces the result's (null for a draft of a rule not saved yet).
   */
  const sendRulePreview = async (reply: FastifyReply, rule: IntegrationRule, body: { jiraKey?: string; freshTicketId?: number },
    resolveClients: () => IntegrationClients | null, noClients: string, integrationId: string | null) => {
    let clients: IntegrationClients | null;
    try {
      clients = resolveClients();
    } catch (error) {
      if (error instanceof ConnectionUnreadableError) return reply.code(409).send({ error: error.message });
      throw error;
    }
    if (!clients) return reply.code(400).send({ error: noClients });
    if ((body.jiraKey && rule.direction === 'FRESH_TO_JIRA') || (body.freshTicketId && rule.direction === 'JIRA_TO_FRESH')) {
      return reply.code(400).send({ error: 'Integration does not permit the requested sync direction' });
    }
    if (body.jiraKey && body.jiraKey.replace(/-\d+$/, '').toUpperCase() !== rule.jiraProjectKey.toUpperCase()) {
      return reply.code(400).send({ error: `Jira issue ${body.jiraKey} does not belong to project ${rule.jiraProjectKey} of the selected integration` });
    }
    try {
      const result: RulePreviewResult = { ...await previewRule(db, clients, rule, body), integrationId };
      return result;
    } catch (err: any) {
      if (err instanceof PreviewTargetMissingError) return reply.code(404).send({ error: err.message });
      if (err?.response?.status === 404) {
        return reply.code(404).send({ error: body.jiraKey ? `Jira issue ${body.jiraKey} not found` : `Freshworks ticket ${body.freshTicketId} not found` });
      }
      return reply.code(500).send({ error: classifySyncError(err).sanitizedMessage });
    }
  };

  fastify.post('/integrations/:id/preview', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const integration = db.getIntegration(req.params.id);
    if (!integration) return reply.code(404).send({ error: 'Integration not found' });
    return sendRulePreview(reply, integration, req.body as { jiraKey?: string; freshTicketId?: number }, () => syncEngine.getClients(integration.id),
      'Integration has no Jira and Freshworks connections assigned', integration.id);
  });

  // The same dry run on the wizard's unsaved rule, normalised exactly as POST /integrations would save it, but never
  // saved: no mapping baselines, no save, and no connection-move guards. An existing id keeps that rule's links,
  // ignored records and creation intents in view (so an UPDATE shows), as they are stored now; a new rule answers
  // integrationId null.
  fastify.post('/integrations/preview-draft', async (req: FastifyRequest, reply: FastifyReply) => {
    const { rule: draft, ...target } = req.body as { rule: Parameters<typeof buildIntegrationRule>[0]; jiraKey?: string; freshTicketId?: number };
    const existing = draft.id ? db.getIntegration(draft.id) : null;
    const rule = buildIntegrationRule(draft, existing);
    const noConnections = 'Select a Jira and a Freshworks connection to preview the rule';
    if (!rule.jiraConnectionId || !rule.freshConnectionId) return reply.code(400).send({ error: noConnections });
    const typeError = connectionTypeError(db, rule);
    if (typeError) return reply.code(400).send({ error: typeError });
    const { jiraConnectionId, freshConnectionId } = rule;
    return sendRulePreview(reply, rule, target, () => syncEngine.clientsForConnections(jiraConnectionId, freshConnectionId),
      noConnections, existing?.id ?? null);
  });

  /**
   * The rule and clients of a bulk preview, saved (`integrationId`) or a draft normalised as in preview-draft. Replies as
   * the single preview does and returns undefined when the preview cannot run.
   */
  const bulkPreviewTarget = (reply: FastifyReply, body: BulkPreviewBody): { rule: IntegrationRule; clients: IntegrationClients } | undefined => {
    let rule: IntegrationRule;
    let resolveClients: () => IntegrationClients | null;
    let noClients = 'Integration has no Jira and Freshworks connections assigned';
    if (body.rule) {
      rule = buildIntegrationRule(body.rule, body.rule.id ? db.getIntegration(body.rule.id) : null);
      noClients = 'Select a Jira and a Freshworks connection to preview the rule';
      const { jiraConnectionId, freshConnectionId } = rule;
      if (!jiraConnectionId || !freshConnectionId) return void reply.code(400).send({ error: noClients });
      const typeError = connectionTypeError(db, rule);
      if (typeError) return void reply.code(400).send({ error: typeError });
      resolveClients = () => syncEngine.clientsForConnections(jiraConnectionId, freshConnectionId);
    } else {
      const saved = db.getIntegration(body.integrationId!);
      if (!saved) return void reply.code(404).send({ error: 'Integration not found' });
      rule = saved;
      resolveClients = () => syncEngine.getClients(saved.id);
    }
    let clients: IntegrationClients | null;
    try {
      clients = resolveClients();
    } catch (error) {
      if (error instanceof ConnectionUnreadableError) return void reply.code(409).send({ error: error.message });
      throw error;
    }
    if (!clients) return void reply.code(400).send({ error: noClients });
    if (rule.direction !== 'BIDIRECTIONAL' && rule.direction !== body.direction) {
      return void reply.code(400).send({ error: 'Integration does not permit the requested sync direction' });
    }
    return { rule, clients };
  };

  // Bulk preview (JFSHD-157): read-only, like the previews above. The dashboard asks for the records once and previews
  // them in small batches, so the server keeps no job state.
  fastify.post('/integrations/preview-bulk/records', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = req.body as BulkPreviewBody & Omit<BulkRecordsRequest, 'direction'>;
    const target = bulkPreviewTarget(reply, body);
    if (!target) return reply;
    try {
      return await listPreviewRecords({ db, rateLimitPause: opts.rateLimitPause }, target.clients, target.rule, body);
    } catch (error) {
      if (error instanceof PreviewPausedError) return reply.code(429).send({ error: error.message, pausedUntil: error.stopped.pausedUntil });
      const { sanitizedMessage } = classifySyncError(error);
      if (!isKnownProviderValidationError(error)) return reply.code(500).send({ error: sanitizedMessage });
      return reply.code(400).send({ error: sanitizedMessage, ...(body.query && { field: 'query' }) });
    }
  });

  fastify.post('/integrations/preview-bulk', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = req.body as BulkPreviewBody & { records: string[] };
    const target = bulkPreviewTarget(reply, body);
    if (!target) return reply;
    return previewRecords({ db, rateLimitPause: opts.rateLimitPause }, target.clients, target.rule, body.direction, body.records);
  });

  // One record against every rule on its site, and the wizard's unsaved rule when the body carries one (normalised as
  // above): read-only, like the previews. A rule that cannot be checked is a row of the answer, never an error.
  fastify.post('/integrations/routing-check', async (req: FastifyRequest, reply: FastifyReply) => {
    const { rule: draft, ...target } = req.body as { connectionId: string; jiraKey?: string; freshTicketId?: number; rule?: Parameters<typeof buildIntegrationRule>[0] };
    const existing = draft?.id ? db.getIntegration(draft.id) : null;
    const rule = draft && buildIntegrationRule(draft, existing);
    const typeError = rule && connectionTypeError(db, rule);
    if (typeError) return reply.code(400).send({ error: typeError });
    try {
      return await checkRouting({ db, syncEngine, rateLimitPause: opts.rateLimitPause, now: new Date(now()) },
        { ...target, ...(rule && { draft: { rule, saved: Boolean(existing) } }) });
    } catch (error) {
      if (error instanceof RoutingCheckError) return reply.code(error.statusCode).send({ error: error.message, ...(error.pausedUntil && { pausedUntil: error.pausedUntil }) });
      throw error;
    }
  });

  fastify.get('/integrations/:id/creation-intents', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    try {
      return { intents: creationIntents.list(req.params.id) };
    } catch (error) {
      if (error instanceof CreationIntentResolutionError) return reply.code(error.statusCode).send({ error: error.message });
      throw error;
    }
  });

  fastify.post('/integrations/:id/creation-intents/resolve', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    try {
      const result = await creationIntents.resolve(req.params.id, req.body as Parameters<CreationIntentService['resolve']>[1]);
      return { success: true, ...result, ...(result.queued && waitsFor(req.params.id)) };
    } catch (error) {
      if (error instanceof CreationIntentResolutionError) return reply.code(error.statusCode).send({ error: error.message });
      return reply.code(502).send({ error: 'Recovery could not be completed; inspect the creation intent before retrying' });
    }
  });

  // Reject an uncertain creation so the next sync creates the record again (JFSHD-116). Not held by the maintenance
  // pause: it only reads the providers and writes SQLite, and the job it queues waits like any other.
  fastify.post('/integrations/:id/creation-intents/reject', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    try {
      const result = await creationIntents.reject(req.params.id, req.body as Parameters<CreationIntentService['reject']>[1], { actor: requestAuthMode.get(req) });
      return { success: true, ...result, ...(result.queued && waitsFor(req.params.id)) };
    } catch (error) {
      if (error instanceof CreationIntentResolutionError) return reply.code(error.statusCode).send({ error: error.message, ...error.details });
      return reply.code(502).send({ error: 'The creation intent could not be rejected; inspect it before retrying' });
    }
  });

  fastify.delete('/integrations/:id', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    if (!db.integrationExists(req.params.id)) return reply.code(404).send({ error: 'Integration not found' });
    // The rule's revisions are kept, with a DELETE revision on top.
    const result = db.deleteIntegration(req.params.id, { actor: actorOf(req) });
    if (result.status === 'removed') auditDetails(req, { summary: { revision: db.currentRuleVersion(req.params.id) } });
    if (result.status === 'busy') return reply.code(409).send({ error: 'Integration has a sync job or migration in progress; cancel the migration and wait for it to stop, or retry shortly' });
    return { success: true, jobsRemoved: result.jobsRemoved };
  });

  // --- Rule history: revisions, diff and rollback ---
  // History of a rule, newest first: also of a deleted rule (its revisions are kept). 404 only when the id has neither.
  fastify.get('/integrations/:id/revisions', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const query = z.object({
      limit: blankAsAbsent(z.coerce.number().int().min(1).max(100).default(20)),
      before: blankAsAbsent(z.coerce.number().int().min(1).optional())
    }).strict().safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: 'Invalid revisions query' });
    const integrationId = req.params.id;
    const exists = db.integrationExists(integrationId);
    const latest = db.currentRuleVersion(integrationId);
    if (!exists && latest === null) return reply.code(404).send({ error: 'Integration not found' });
    const { limit, before } = query.data;
    const rows = db.listIntegrationRevisions(integrationId, { limit: limit + 1, before });
    const page = rows.slice(0, limit);
    const currentVersion = exists ? latest : null;
    // Each revision is compared with the previous one that has a configuration; the oldest of the page looks further back.
    let previous: RuleSnapshot | null = page.length ? db.previousRevisionSnapshot(integrationId, page[page.length - 1].version) : null;
    const revisions: IntegrationRevision[] = [];
    for (const row of [...page].reverse()) {
      revisions.unshift({
        version: row.version, kind: row.kind, actor: row.actor, summary: row.summary, note: row.note, restoredVersion: row.restoredVersion,
        createdAt: row.createdAt,
        changes: row.snapshot && previous ? diffRuleSnapshots(previous, row.snapshot) : [],
        restorable: exists && row.snapshot !== null && row.kind !== 'DELETE' && row.version !== currentVersion
      });
      if (row.snapshot) previous = row.snapshot;
    }
    const result: IntegrationRevisionsPage = { integrationId, currentVersion, revisions, nextBefore: rows.length > limit ? page[page.length - 1].version : null };
    return result;
  });

  /**
   * Restores the configuration of an earlier revision as an ordinary save (the same guards, mapping baselines and
   * revision), keeping the rule's current connections, slug and on/off state. Writes nothing to Jira or Freshworks.
   */
  fastify.post('/integrations/:id/revisions/:version/rollback', async (req: FastifyRequest<{ Params: { id: string; version: string } }>, reply: FastifyReply) => {
    const integrationId = req.params.id;
    if (!/^[1-9]\d{0,8}$/.test(req.params.version)) return reply.code(400).send({ error: 'Invalid revision version' });
    const version = Number(req.params.version);
    if (!db.integrationExists(integrationId)) return reply.code(404).send({ error: 'Integration not found' });
    const revision = db.getIntegrationRevision(integrationId, version);
    if (!revision) return reply.code(404).send({ error: 'Revision not found' });
    let current: IntegrationRule;
    try {
      current = db.getIntegration(integrationId)!;
    } catch {
      // Fixed text: the parse error would quote the stored row (Project Pitfalls §25).
      return reply.code(409).send({ error: 'The stored configuration of this rule cannot be read, so no revision can be restored over it; delete the rule instead' });
    }
    if (revision.kind === 'DELETE') return reply.code(409).send({ error: `Revision ${version} records a deletion and cannot be restored` });
    if (!revision.snapshot) return reply.code(409).send({ error: `Revision ${version} has no stored configuration and cannot be restored` });
    const { id: _id, createdAt: _created, updatedAt: _updated, ...snapshot } = revision.snapshot as RuleSnapshot & { createdAt?: string; updatedAt?: string };
    // The slug is the rule's identity for a declarative apply, so it stays like the connections.
    const instance = { jiraConnectionId: current.jiraConnectionId ?? null, freshConnectionId: current.freshConnectionId ?? null, enabled: current.enabled,
      slug: current.slug ?? null };
    const body = { ...Object.fromEntries(Object.entries(snapshot).filter(([, value]) => value !== null && value !== undefined)), ...instance, id: integrationId };
    const parsed = integrationSchema.safeParse(body);
    if (!parsed.success) {
      const details = validationDetails(parsed.error);
      return reply.code(400).send({ error: `Revision ${version} cannot be restored: ${parsed.error.issues[0]?.message ?? 'invalid configuration'}`, details });
    }
    // Built as a new rule, so nothing falls back to the stored one: a setting the revision does not have is cleared or
    // takes its default. Compared after normalisation, as the save that records the revision compares it.
    const rule = { ...buildIntegrationRule(parsed.data as Parameters<typeof buildIntegrationRule>[0], null), createdAt: current.createdAt };
    if (diffRuleSnapshots(rule, current).length === 0) {
      return reply.code(409).send({ error: `Revision ${version} matches the current configuration` });
    }
    const changeNote = (req.body as { changeNote?: string } | undefined)?.changeNote;
    const result = saveRule(rule, current, { actor: actorOf(req), kind: 'ROLLBACK', note: changeNote ?? null, restoredVersion: version });
    if (!result.ok) return reply.code(result.status).send({ error: result.error });
    auditDetails(req, { summary: { ...ruleSaveAudit(result), restoredVersion: version } });
    return { success: true, integration: result.rule, version: result.version };
  });

  const handleExternalImport = async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      const configJson = req.body;
      const rules = importExternalConfig(configJson);
      const warnings = externalConfigWarnings(configJson);
      db.runInTransaction(() => {
        // Connections and the slug are not part of an external configuration: keep those of a rule that is replaced.
        for (const rule of rules) {
          const existing = db.getIntegration(rule.id);
          rule.jiraConnectionId = existing?.jiraConnectionId ?? null;
          rule.freshConnectionId = existing?.freshConnectionId ?? null;
          rule.slug = existing?.slug;
          const freshConfig = rule.freshConnectionId ? db.getFreshConnectionConfig(rule.freshConnectionId) : null;
          if (freshConfig && rule.enabled) {
            assertFreshRuleOptionsSupported(freshConfig.platform, rule);
            if (rule.direction !== 'FRESH_TO_JIRA') assertFreshTicketTypeCanCreate(freshConfig.platform, rule.freshTicketType);
          }
        }
        const actor = actorOf(req);
        for (const rule of rules) {
          if (db.getIntegration(rule.id)) syncEngine.initializeMappingSignatures?.(rule.id);
          db.saveIntegration(rule, { actor, kind: 'IMPORT' });
        }
      });
      auditDetails(req, { summary: { count: rules.length, integrationIds: rules.map(rule => rule.id) } });
      return { success: true, count: rules.length, integrations: rules, warnings };
    } catch (err: any) {
      return reply.code(400).send({ error: err.message });
    }
  };

  fastify.post('/integrations/import/external', handleExternalImport);

  // --- Historical Migration / Bulk Sync Endpoints ---
  fastify.post('/migration/dry-run', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = req.body as {
      integrationId: string;
      direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';
      query?: string;
    };

    if (!body.integrationId || !body.direction) {
      return reply.code(400).send({ error: 'integrationId and direction are required' });
    }

    try {
      const result = await migrationEngine.dryRun(body);
      return result;
    } catch (err: any) {
      if (err instanceof MigrationError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      return reply.code(500).send({ error: classifySyncError(err).sanitizedMessage });
    }
  });

  fastify.post('/migration/start', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = req.body as {
      integrationId: string;
      direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA';
      query?: string;
    };

    if (!body.integrationId || !body.direction) {
      return reply.code(400).send({ error: 'integrationId and direction are required' });
    }

    auditDetails(req, { summary: { integrationId: body.integrationId, direction: body.direction } });
    try {
      const task = await migrationEngine.startMigration(body);
      auditDetails(req, { resourceId: task.id });
      return { success: true, task };
    } catch (err: any) {
      if (err instanceof MigrationError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      return reply.code(500).send({ error: classifySyncError(err).sanitizedMessage });
    }
  });

  /**
   * Link reconcile after a restore (JFSHD-134): a background RECONCILE task that links the pairs of a disabled rule proven
   * on both records, writing nothing to Jira or Freshworks. Status and cancel go through the migration task routes.
   */
  fastify.post('/integrations/:id/reconcile-links', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const since = (req.body as { since?: string } | undefined)?.since;
    try {
      const task = migrationEngine.startReconcile(req.params.id, { since, actor: requestAuthMode.get(req) });
      auditDetails(req, { summary: { taskId: task.id, since: task.query } });
      return reply.code(202).send({ success: true, task });
    } catch (err) {
      if (err instanceof MigrationError) return reply.code(err.statusCode).send({ error: err.message });
      throw err;
    }
  });

  fastify.get('/migration/tasks', async () => {
    // A link reconcile does not wait for maintenance.
    return { tasks: db.getAllMigrationTasks().map(task => task.status === 'RUNNING' && task.kind !== 'RECONCILE' ? { ...task, ...waitsFor(task.integrationId) } : task) };
  });

  fastify.post('/migration/cancel/:id', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    if (!migrationEngine.cancelMigration(req.params.id)) return reply.code(404).send({ error: 'Migration task is not running' });
    return { success: true };
  });

  fastify.post('/migration/pause/:id', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    if (db.getMigrationTask(req.params.id)?.kind === 'RECONCILE') return reply.code(409).send({ error: 'A link reconcile cannot be paused; cancel it instead' });
    if (!migrationEngine.pauseMigration(req.params.id)) return reply.code(404).send({ error: 'Migration task is not running' });
    return { success: true };
  });

  /** Goes on with a stopped migration (JFSHD-164): the records left, or the failed ones of a completed migration. */
  const continueMigration = (retryFailed: boolean) => async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    try {
      return reply.code(202).send({ success: true, task: migrationEngine.resumeMigration(req.params.id, { retryFailed }) });
    } catch (err) {
      if (err instanceof MigrationError) return reply.code(err.statusCode).send({ error: err.message });
      throw err;
    }
  };
  fastify.post('/migration/resume/:id', continueMigration(false));
  fastify.post('/migration/retry-failed/:id', continueMigration(true));

  // The records of a migration with their outcomes, in processing order.
  fastify.get('/migration/tasks/:id/items', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const query = z.object({
      limit: blankAsAbsent(z.coerce.number().int().min(1).max(500).default(100)),
      after: blankAsAbsent(z.coerce.number().int().min(0).optional()),
      status: blankAsAbsent(z.enum(['PENDING', 'SYNCED', 'SKIPPED', 'FAILED']).optional()),
      q: blankAsAbsent(z.string().trim().max(200).optional())
    }).strict().safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: 'Invalid migration items query' });
    if (!db.getMigrationTask(req.params.id)) return reply.code(404).send({ error: 'Migration task not found' });
    const { limit, after, status, q } = query.data;
    const rows = db.listMigrationItems(req.params.id, { limit: limit + 1, after, status, query: q });
    const items = rows.slice(0, limit);
    const page: MigrationItemsPage = { items, nextAfter: rows.length > limit ? items[items.length - 1].id : null };
    return page;
  });

  fastify.get('/migration/tasks/:id/export', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const task = db.getMigrationTask(req.params.id);
    if (!task) return reply.code(404).send({ error: 'Migration task not found' });
    if (!task.itemsStored) return reply.code(409).send({ error: 'This task keeps no item list to export' });
    reply.header('content-type', 'text/csv; charset=utf-8');
    reply.header('content-disposition', `attachment; filename="migration-${task.id}.csv"`);
    reply.header('cache-control', 'no-store');
    return reply.send(Readable.from(exportMigrationItems(db, task)));
  });

  const removeMigrationTask = async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const result = db.deleteMigrationTask(req.params.id);
    if (result === 'NOT_FOUND') return reply.code(404).send({ error: 'Migration task not found' });
    if (result === 'RUNNING') return reply.code(409).send({ error: 'Cannot delete a migration task that has not stopped; cancel it first or wait for it to stop' });
    return { success: true };
  };

  fastify.delete('/migration/tasks/:id', removeMigrationTask);

  fastify.post('/migration/tasks/:id/delete', removeMigrationTask);

  fastify.post('/migration/clear', async () => {
    const cleared = db.clearMigrationTasks();
    return { success: true, cleared };
  });

  // --- Logs & Audit ---
  fastify.get('/logs', async (req: FastifyRequest<{ Querystring: { limit?: string; offset?: string; status?: string } }>) => {
    const query = z.object({ limit: z.coerce.number().int().min(1).max(500).default(50), offset: z.coerce.number().int().min(0).default(0), status: z.enum(['SUCCESS', 'FAILED', 'SKIPPED']).optional() }).parse(req.query);
    const { limit, offset, status } = query;

    const logs = db.getLogs(limit, offset, status);
    return { logs };
  });

  /** Adds `traceCount` (debug traces kept for the run, 0 when none) to a page of runs; unchanged when tracing is off. */
  const withTraceCounts = <T extends { runId: string }>(runs: T[]): Array<T & { traceCount?: number }> => {
    if (!traceStore?.enabled) return runs;
    const counts = traceStore.countByRunIds(runs.map(run => run.runId));
    return runs.map(run => ({ ...run, traceCount: counts.get(run.runId) ?? 0 }));
  };

  // One row per processed record, with its entries; the status filter applies to runs, the other filters to entries.
  fastify.get('/logs/runs', async (req: FastifyRequest, reply: FastifyReply) => {
    const query = z.object({
      limit: blankAsAbsent(z.coerce.number().int().min(1).max(200).default(50)),
      offset: blankAsAbsent(z.coerce.number().int().min(0).optional()),
      cursor: blankAsAbsent(z.coerce.number().int().min(1).optional()),
      runId: z.string().trim().min(1).max(100).optional(),
      ...logFilterShape
    }).strict().safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: 'Invalid log query' });
    const { limit, offset, cursor, runId } = query.data;
    const resolver = recordRefResolver(db);
    if (runId) {
      const run = db.getLogRun(runId);
      return { runs: withTraceCounts(run ? [resolver.enrich(run)] : []), nextCursor: null };
    }
    const filters = toLogFilters(query.data);
    if (!filters || (offset !== undefined && cursor !== undefined)) return reply.code(400).send({ error: 'Invalid log query' });
    const result = db.searchLogRuns({ limit, offset, cursor, filters });
    return { runs: withTraceCounts(result.runs.map(resolver.enrich)), nextCursor: result.nextCursor };
  });

  // Administrative changes through this API, newest first (keyset paging by `cursor`); never purged.
  fastify.get('/audit/admin', async (req: FastifyRequest, reply: FastifyReply) => {
    const filter = blankAsAbsent(z.string().max(200).optional());
    const query = z.object({
      limit: blankAsAbsent(z.coerce.number().int().min(1).max(200).default(50)),
      cursor: blankAsAbsent(z.coerce.number().int().min(1).optional()),
      action: filter, resourceType: filter, resourceId: filter, actor: filter,
      from: blankAsAbsent(z.string().max(40).optional()),
      to: blankAsAbsent(z.string().max(40).optional())
    }).strict().safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: 'Invalid audit query' });
    const { from: rawFrom, to: rawTo, ...rest } = query.data;
    const from = rawFrom === undefined ? undefined : parseLogBound(rawFrom, false);
    const to = rawTo === undefined ? undefined : parseLogBound(rawTo, true);
    if (from === null || to === null || (from !== undefined && to !== undefined && from >= to)) return reply.code(400).send({ error: 'Invalid audit query' });
    const result: AdminAuditPage = db.searchAdminAudit({ ...rest, from, to });
    return result;
  });

  // Streams the filtered audit log as CSV (one row per entry) or JSON (runs), at most LOG_EXPORT_MAX_RUNS runs.
  fastify.get('/logs/export', async (req: FastifyRequest, reply: FastifyReply) => {
    const query = z.object({ format: z.enum(['csv', 'json']), ...logFilterShape }).strict().safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: 'Invalid log query' });
    const filters = toLogFilters(query.data);
    if (!filters) return reply.code(400).send({ error: 'Invalid log query' });
    const { format } = query.data;
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
    reply.header('content-type', format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8');
    reply.header('content-disposition', `attachment; filename="sync-logs-${stamp}.${format}"`);
    reply.header('cache-control', 'no-store');
    return reply.send(Readable.from(exportLogs(db, format, filters)));
  });

  // --- Debug traces (Project Pitfalls §48): one trace per execution, kept in their own file; reads only ---
  const traceFilterEcho = (query: Record<string, unknown>): Record<string, string | number | boolean | undefined> => {
    const echo: Record<string, string | number | boolean | undefined> = {};
    for (const key of ['kind', 'integrationId', 'direction', 'failed', 'record', 'runId', 'from', 'to']) {
      if (typeof query[key] === 'string') echo[key] = query[key] as string;
    }
    return echo;
  };

  // The record context of a download or export reads the gates as GET /api/queue does; it never claims or changes a job.
  const traceRecordContextDeps = (): TraceRecordContextDeps => ({
    syncEngine, rateLimitPause: opts.rateLimitPause, runningKeys: opts.queueWorker?.runningDedupKeys(), now: now()
  });

  fastify.get('/traces', async (req: FastifyRequest, reply: FastifyReply) => {
    const query = z.object({
      limit: blankAsAbsent(z.coerce.number().int().min(1).max(200).default(50)),
      cursor: blankAsAbsent(z.string().regex(/^\d{1,16}$/).optional()),
      ...traceFilterShape
    }).strict().safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: 'Invalid trace query' });
    const filters = toTraceFilters(query.data);
    if (!filters) return reply.code(400).send({ error: 'Invalid trace query' });
    if (!traceStore?.enabled) return { traces: [], nextCursor: null };
    const page = traceStore.list(filters, { cursor: query.data.cursor, limit: query.data.limit });
    const nameOf = integrationNamer(db);
    return { traces: page.traces.map(trace => ({ ...trace, integrationName: nameOf(trace.integrationId) })), nextCursor: page.nextCursor };
  });

  // Registered before /traces/:id; the static segment wins either way.
  fastify.get('/traces/export', async (req: FastifyRequest, reply: FastifyReply) => {
    const query = z.object({ ...traceFilterShape }).strict().safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: 'Invalid trace query' });
    const filters = toTraceFilters(query.data);
    if (!filters) return reply.code(400).send({ error: 'Invalid trace query' });
    if (!traceStore?.enabled) return reply.code(404).send({ error: 'Debug traces are off' });
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
    const { version, build } = appVersion();
    reply.header('content-type', 'text/plain; charset=utf-8');
    reply.header('content-disposition', `attachment; filename="sync-traces-${stamp}.log"`);
    reply.header('cache-control', 'no-store');
    return reply.send(Readable.from(exportTraces(db, traceStore, filters, { version, build, filter: traceFilterEcho(query.data) }, { recordContext: traceRecordContextDeps() })));
  });

  fastify.get('/traces/:id', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const found = traceStore?.enabled ? traceStore.get(req.params.id) : null;
    if (!found) return reply.code(404).send({ error: 'Trace not found' });
    const detail = { trace: { ...found.trace, integrationName: integrationNamer(db)(found.trace.integrationId) }, lines: found.lines };
    return detail;
  });

  fastify.get('/traces/:id/download', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const found = traceStore?.enabled ? traceStore.get(req.params.id) : null;
    if (!found) return reply.code(404).send({ error: 'Trace not found' });
    const trace = { ...found.trace, integrationName: integrationNamer(db)(found.trace.integrationId) };
    const { version, build } = appVersion();
    reply.header('content-type', 'text/plain; charset=utf-8');
    reply.header('content-disposition', `attachment; filename="sync-trace-${trace.id.slice(0, 8)}.log"`);
    reply.header('cache-control', 'no-store');
    return reply.send(renderTraceFile(db, [{ trace, lines: found.lines }], { version, build, filter: { id: trace.id } }, traceRecordContextDeps()));
  });

  // --- Manual Sync Trigger ---
  fastify.post('/sync/manual', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = req.body as { jiraKey?: string; freshTicketId?: number; integrationId?: string; resumeCreationRecovery?: true };

    const jiraProject = body.jiraKey?.replace(/-\d+$/, '').toUpperCase();

    // Records are identified within a connection, so the integration must be known: pick it when exactly one fits.
    if (!body.integrationId) {
      const candidates = db.getAllIntegrations().filter(rule => rule.enabled && rule.jiraConnectionId && rule.freshConnectionId &&
        (jiraProject ? rule.direction !== 'FRESH_TO_JIRA' && rule.jiraProjectKey.toUpperCase() === jiraProject : rule.direction !== 'JIRA_TO_FRESH'));
      // Several rules can match: the one that already links the record is the only sensible target.
      const linked = candidates.length > 1 ? candidates.filter(c => (body.jiraKey
        ? db.getSyncLinkByJiraKey(c.jiraConnectionId!, body.jiraKey)
        : db.getSyncLinkByFreshId(c.freshConnectionId!, Number(body.freshTicketId)))?.integrationId === c.id) : [];
      const chosen = linked.length === 1 ? linked : candidates;
      if (chosen.length !== 1) {
        return reply.code(400).send({ error: `integrationId is required: ${chosen.length ? 'several integrations match' : 'no enabled integration with connections matches'} this record` });
      }
      body.integrationId = chosen[0].id;
    }
    const integration = db.getIntegration(body.integrationId);
    if (!integration) return reply.code(404).send({ error: 'Integration not found' });
    if (!integration.enabled) return reply.code(400).send({ error: 'Integration is disabled' });
    if (!integration.jiraConnectionId || !integration.freshConnectionId) return reply.code(400).send({ error: 'Integration has no Jira and Freshworks connections assigned' });
    if ((body.jiraKey && integration.direction === 'FRESH_TO_JIRA') || (body.freshTicketId && integration.direction === 'JIRA_TO_FRESH')) {
      return reply.code(400).send({ error: 'Integration does not permit the requested sync direction' });
    }
    if (body.jiraKey && jiraProject !== integration.jiraProjectKey.toUpperCase()) {
      return reply.code(400).send({ error: `Jira issue ${body.jiraKey} does not belong to project ${integration.jiraProjectKey} of the selected integration` });
    }
    const link = body.jiraKey ? db.getSyncLinkByJiraKey(integration.jiraConnectionId, body.jiraKey) : db.getSyncLinkByFreshId(integration.freshConnectionId, body.freshTicketId!);
    if (link && link.integrationId !== body.integrationId) return reply.code(409).send({ error: 'Entity is already linked under another integration' });
    if (body.resumeCreationRecovery && !link?.metadata?.creationRecoveryNeedsReview) {
      return reply.code(409).send({ error: 'The selected record does not have a linked creation that needs recovery review' });
    }

    const jobId = crypto.randomUUID();
    auditDetails(req, { resourceId: body.integrationId, summary: { jobId, jiraKey: body.jiraKey, freshTicketId: body.freshTicketId } });
    db.pushQueueJob({
      id: jobId,
      type: 'MANUAL_SYNC',
      payload: body.resumeCreationRecovery && link ? { ...body, linkId: link.id } : body,
      maxAttempts: 3
    });

    return { success: true, jobId, ...waitsFor(body.integrationId) };
  });

  fastify.get('/queue', async (req: FastifyRequest, reply: FastifyReply) => {
    const upper = <T extends readonly [string, ...string[]]>(values: T) => z.string().transform(value => value.toUpperCase()).pipe(z.enum(values));
    const query = z.object({
      status: upper(['FAILED', 'PENDING', 'PROCESSING', 'COMPLETED'] as const).default('FAILED'),
      limit: z.coerce.number().int().min(1).max(200).default(50),
      offset: z.coerce.number().int().min(0).default(0),
      integrationId: z.string().trim().min(1).max(200).optional(),
      tier: upper(QUEUE_TIERS).optional(),
      // What holds a PENDING job now; only PENDING jobs wait.
      hold: upper(['READY', 'MAINTENANCE', 'SCHEDULE', 'RATE_LIMIT', 'CONNECTION', 'RECORD_BUSY', 'RETRY', 'DELAY'] as const).optional()
    }).strict().safeParse(req.query);
    if (!query.success || (query.data.hold && query.data.status !== 'PENDING')) return reply.code(400).send({ error: 'Invalid queue query' });
    const { status, limit, offset, integrationId, tier, hold } = query.data;
    const { rules, invalid } = db.listIntegrations();
    // Every gate is read once for the whole page, the way the worker reads it; nothing here calls a provider.
    const waitContext = status === 'PENDING' ? queueWaitContext({
      db, rules, syncEngine, rateLimitPause: opts.rateLimitPause, runningKeys: opts.queueWorker?.runningDedupKeys(), now: now()
    }) : null;
    const { jobs, total } = db.listQueueJobs(status, limit, offset, {
      integrationId, priority: tier ? QUEUE_PRIORITY[tier] : undefined, hold, wait: waitContext ? queueWaitSql(waitContext) : undefined
    });
    const ruleInfo = new Map<string, NonNullable<QueueListJob['rule']>>([
      ...rules.map(rule => [rule.id, { name: rule.name, enabled: rule.enabled, unreadable: false }] as const),
      ...invalid.map(rule => [rule.id, { name: rule.name, enabled: rule.enabled, unreadable: true }] as const)
    ]);
    const resolver = recordRefResolver(db);
    return {
      jobs: jobs.map((row): QueueListJob => {
        const { jiraUrl, freshUrl } = resolver.refs(row.integrationId, row.jiraKey, row.freshTicketId);
        // The rule lets the Queue page offer the error hint's fix; the payload itself is never returned.
        return {
          id: row.id, type: row.type as QueueListJob['type'], status: row.status as QueueListJob['status'],
          attempts: row.attempts, maxAttempts: row.maxAttempts, retryBudget: row.retryBudget, lastError: redactError(row.lastError),
          scheduledAt: row.scheduledAt, createdAt: row.createdAt, updatedAt: row.updatedAt, entity: row.entity,
          integrationId: row.integrationId,
          direction: row.direction ?? null, jiraKey: row.jiraKey ?? null, freshTicketId: row.freshTicketId ?? null,
          rule: row.integrationId ? ruleInfo.get(row.integrationId) ?? null : null,
          tier: QUEUE_TIERS.find(name => QUEUE_PRIORITY[name] === row.priority) ?? null,
          lastDeferral: row.deferralReason && row.deferredAt ? { reason: redactError(row.deferralReason) ?? '', at: row.deferredAt } : null,
          jiraUrl, freshUrl,
          ...(waitContext ? { wait: explainWait(row, waitContext) } : {})
        };
      }),
      total
    };
  });

  // `held`: how many of the requeued jobs wait for maintenance; absent when none does.
  fastify.post('/queue/retry-all', async () => {
    const rules = new Map<string | null, number>();
    const result = db.retryFailedJobs(undefined, rules);
    const maintenance = readMaintenance(db, now());
    const held = [...rules].reduce((sum, [id, count]) => sum + (maintenance.holds(id === null ? null : db.getRuleConnections(id)) ? count : 0), 0);
    return { ...result, ...(held && { held }) };
  });

  fastify.post('/queue/:id/retry', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const job = db.getQueueJob(req.params.id);
    if (!job) return reply.code(404).send({ error: 'Queue job not found' });
    if (job.status !== 'FAILED') return reply.code(409).send({ error: 'Only FAILED jobs can be retried' });
    return { ...db.retryFailedJobs([job.id]), ...waitsFor(job.integrationId) };
  });

  fastify.delete('/queue/failed', async (req: FastifyRequest) => {
    const deleted = db.deleteFailedJobs();
    req.log.info({ deleted }, 'Dismissed failed queue jobs');
    return { deleted };
  });

  fastify.delete('/queue/:id', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const job = db.getQueueJob(req.params.id);
    if (!job) return reply.code(404).send({ error: 'Queue job not found' });
    if (job.status !== 'FAILED') return reply.code(409).send({ error: 'Only FAILED jobs can be dismissed' });
    const deleted = db.deleteFailedJobs([job.id]);
    req.log.info({ deleted }, 'Dismissed failed queue jobs');
    return { deleted };
  });

  fastify.get('/queue/jobs/:id', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const job = db.getQueueJob(req.params.id);
    if (!job) return reply.code(404).send({ error: 'Queue job not found' });
    const lastError = redactError(job.lastError);
    return { job: { ...job, lastError } };
  });

  fastify.get('/links', async (req: FastifyRequest, reply: FastifyReply) => {
    const query = z.object({
      limit: z.coerce.number().int().min(1).max(200).default(50),
      offset: z.coerce.number().int().min(0).default(0),
      q: z.string().trim().max(100).optional(),
      attention: z.literal('1').optional(),
      integrationId: z.string().trim().min(1).max(200).optional()
    }).strict().safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: 'Invalid links query' });
    const effects = new Map<string, ReturnType<typeof db.listSideEffectIntents>>();
    const effectsOf = (integrationId: string) => {
      if (!effects.has(integrationId)) effects.set(integrationId, db.listSideEffectIntents(integrationId));
      return effects.get(integrationId)!;
    };
    const { attention, ...paging } = query.data;
    const { links, total } = db.listSyncLinks({
      ...paging,
      filter: attention ? link => {
        const state = linkState(link, effectsOf(link.integrationId).some(effect => effect.linkId === link.id));
        return state === 'NEEDS_REVIEW' || state === 'MISSING_REMOTE' || state === 'RECOVERY_PENDING';
      } : undefined
    });
    const integrations = new Map<string, IntegrationRule | null>();
    const integrationOf = (id: string) => {
      if (!integrations.has(id)) {
        let rule: IntegrationRule | null;
        // A rule whose configuration cannot be parsed gives no name and no URLs instead of a failed list.
        try { rule = db.getIntegration(id); } catch { rule = null; }
        integrations.set(id, rule);
      }
      return integrations.get(id)!;
    };
    // Unreadable credentials (encrypted rows without the key) give null URLs instead of a failed list.
    const connectionOf = connectionReader(db);
    return {
      links: links.map(link => {
        const rule = integrationOf(link.integrationId);
        return linkRow(link, rule, connectionOf(rule?.jiraConnectionId), connectionOf(rule?.freshConnectionId),
          effectsOf(link.integrationId).filter(effect => effect.linkId === link.id));
      }),
      total
    };
  });

  // One pair for the expanded row of the Synced issues page: read-only, no provider call, a whitelist (Project Pitfalls §13).
  fastify.get('/links/:id/details', async (req: FastifyRequest, reply: FastifyReply) => {
    const params = z.object({ id: z.string().trim().min(1).max(200) }).safeParse(req.params);
    const query = z.object({}).strict().safeParse(req.query);
    if (!params.success || !query.success) return reply.code(400).send({ error: 'Invalid link details query' });
    const link = db.getSyncLinkByLinkId(params.data.id);
    if (!link) return reply.code(404).send({ error: 'Sync link not found' });
    let rule: IntegrationRule | null;
    // A rule whose configuration cannot be parsed gives no name and no URLs (Project Pitfalls §25).
    try { rule = db.getIntegration(link.integrationId); } catch { rule = null; }
    const connectionOf = connectionReader(db);
    // The pair's history: the runs of its Freshworks ticket under its rule (an indexed walk, §27). The ticket id stays
    // when the Jira issue moves, and sub-task runs carry their parent's ticket.
    const { runs, nextCursor } = db.searchLogRuns({ limit: 5, filters: { q: `#${link.freshTicketId}`, integrationId: link.integrationId } });
    const details: LinkDetails = {
      link: linkRow(link, rule, connectionOf(rule?.jiraConnectionId), connectionOf(rule?.freshConnectionId),
        db.listSideEffectIntents(link.integrationId).filter(effect => effect.linkId === link.id)),
      jira: linkSideState(link.metadata?.jiraSnapshot),
      fresh: linkSideState(link.metadata?.freshSnapshot),
      runs: runs.map(run => ({
        runId: run.runId, status: run.status, attempts: run.attempts, startedAt: run.startedAt, endedAt: run.endedAt,
        triggerSource: run.triggerSource, action: run.action, direction: run.direction, ruleVersion: run.ruleVersion, jiraKey: run.jiraKey, freshId: run.freshId,
        message: redactMarkers(run.message ?? ''),
        error: run.error ? redactMarkers(redactError(run.error) ?? '') : undefined
      })),
      moreRuns: nextCursor !== null
    };
    return details;
  });

  fastify.get('/integrations/:id/links', async (req: FastifyRequest<{ Params: { id: string }; Querystring: { jiraKey?: string; freshTicketId?: string } }>, reply: FastifyReply) => {
    const rule = db.getIntegration(req.params.id);
    if (!rule) return reply.code(404).send({ error: 'Integration not found' });
    const query = z.object({ jiraKey: text.optional(), freshTicketId: positiveId.optional() }).strict()
      .refine(value => Boolean(value.jiraKey) !== Boolean(value.freshTicketId)).safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: 'Provide exactly one valid entity identifier' });
    if (!rule.jiraConnectionId || !rule.freshConnectionId) return { link: null };
    const found = query.data.jiraKey ? db.getSyncLinkByJiraKey(rule.jiraConnectionId, query.data.jiraKey) : db.getSyncLinkByFreshId(rule.freshConnectionId, query.data.freshTicketId!);
    if (!found || found.integrationId !== req.params.id) return { link: null };
    return { link: { id: found.id, integrationId: found.integrationId, jiraIssueId: found.jiraIssueId,
      jiraIssueKey: found.jiraIssueKey, freshTicketId: found.freshTicketId, lastSyncedAt: found.lastSyncedAt,
      creationRecoveryNeedsReview: found.metadata?.creationRecoveryNeedsReview,
      state: linkState(found, db.getLinkIdsWithSideEffectIntents(found.integrationId).has(found.id), rule.freshClosedStatuses) } };
  });

  fastify.delete('/integrations/:id/links/:linkId', async (req: FastifyRequest<{ Params: { id: string; linkId: string } }>, reply: FastifyReply) => {
    const link = db.getSyncLinkById(req.params.id, req.params.linkId);
    if (!link || link.integrationId !== req.params.id) return reply.code(404).send({ error: 'Sync link not found' });
    const clients = syncEngine.getClients(link.integrationId);
    if (!clients) return reply.code(502).send({ error: 'Provider configuration is unavailable' });
    const result = await syncEngine.withLinkLock(link.id, async () => {
      const checks = await Promise.allSettled([
        clients.jiraClient.getIssue(link.jiraIssueKey),
        clients.freshClient.getTicket(link.freshTicketId)
      ]);
      const [jiraCheck, freshCheck] = checks;
      if (jiraCheck.status === 'fulfilled') return { status: 'exists' as const };
      if (jiraCheck.reason?.response?.status !== 404) return { status: 'unconfirmed' as const };
      if (freshCheck.status === 'fulfilled') {
        const id = freshCheck.value?.id;
        if (!((typeof id === 'number' && Number.isSafeInteger(id)) || (typeof id === 'string' && /^[1-9]\d*$/.test(id))) || Number(id) !== link.freshTicketId) {
          return { status: 'unconfirmed' as const };
        }
        if (freshCheck.value?.deleted !== true) return { status: 'exists' as const };
      } else if (freshCheck.reason?.response?.status !== 404) return { status: 'unconfirmed' as const };
      return db.retireSyncLink(link.integrationId, link.id, link.jiraIssueKey, link.freshTicketId);
    });
    if (!result.acquired || result.value?.status === 'processing') return reply.code(409).send({ error: 'Sync link is being processed' });
    if (result.value?.status === 'exists') return reply.code(409).send({ error: 'A linked provider record still exists' });
    if (result.value?.status === 'unconfirmed') return reply.code(502).send({ error: 'Unable to confirm that both provider records are absent' });
    if (result.value?.status !== 'removed') return reply.code(404).send({ error: 'Sync link not found' });
    return { success: true, removed: true, pendingJobsRemoved: result.value.pendingJobsRemoved };
  });

  const sendManualLinkError = (reply: FastifyReply, error: unknown) => {
    if (error instanceof ManualLinkError) return reply.code(error.statusCode).send({ error: error.message, ...error.details });
    throw error;
  };

  // Link an existing Jira issue with an existing Freshworks ticket (JFSHD-108).
  fastify.post('/integrations/:id/links', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const request = req.body as Parameters<ManualLinkService['link']>[1];
    // The pairing artifacts are written to Jira and Freshworks inside this request, not through the queue, so the
    // maintenance pause cannot hold them: refuse them instead. Without artifacts a link writes nothing remote.
    const maintenance = request.pairingArtifacts !== false ? maintenanceHoldOf(db, req.params.id, now()) : null;
    if (maintenance) {
      if (!db.integrationExists(req.params.id)) return reply.code(404).send({ error: 'Integration not found' });
      const orLink = 'or link without pairing artifacts (they are written to Jira and Freshworks at once)';
      return reply.code(409).send({ error: maintenanceState(db).paused ? `Sync is paused for maintenance; resume it, ${orLink}` : `${maintenance.detail}. Wait for its end, ${orLink}` });
    }
    try {
      // The sub-task and task counts are for link reconcile; this route answers as before.
      const { subtasks: _subtasks, tasks: _tasks, ...result } = await manualLinks.link(req.params.id, request, requestAuthMode.get(req));
      auditDetails(req, { summary: { linkId: result.link?.id, jiraKey: request.jiraKey, freshTicketId: request.freshTicketId } });
      return reply.code(201).send({ ...result, ...(result.jobId && waitsFor(req.params.id)) });
    } catch (error) {
      return sendManualLinkError(reply, error);
    }
  });

  // Bulk link of existing pairs from the operator's list (JFSHD-185). The dashboard reads the file and sends its pairs a
  // few at a time: first the check, which stores nothing, then the ready ones. Neither writes to Jira or Freshworks, so
  // both work while sync is paused for maintenance.
  const bulkLink = async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply, link?: { basis: string; actor?: string }) => {
    const { pairs } = req.body as { pairs: PairRequest[] };
    try {
      const result = await bulkLinkPairs({ db, manualLinks, rateLimitPause: opts.rateLimitPause }, req.params.id, pairs, link);
      if (link) {
        // Counts only: neither the pairs nor anything else of the operator's file.
        const counts: Record<string, number> = {};
        for (const { status } of result.rows) counts[status] = (counts[status] ?? 0) + 1;
        auditDetails(req, { summary: { pairs: pairs.length, ...counts, unprocessed: pairs.length - result.rows.length } });
      }
      return result;
    } catch (error) {
      if (error instanceof ConnectionUnreadableError) return reply.code(409).send({ error: error.message });
      return sendManualLinkError(reply, error);
    }
  };
  fastify.post('/integrations/:id/links/bulk/check', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => bulkLink(req, reply));
  fastify.post('/integrations/:id/links/bulk', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) =>
    bulkLink(req, reply, { basis: (req.body as { basis: string }).basis, actor: requestAuthMode.get(req) }));

  // Unlink a live pair; both provider records stay as they are.
  fastify.post('/integrations/:id/links/:linkId/unlink', async (req: FastifyRequest<{ Params: { id: string; linkId: string } }>, reply: FastifyReply) => {
    try {
      const result = await manualLinks.unlink(req.params.id, req.params.linkId, req.body as Parameters<ManualLinkService['unlink']>[2], requestAuthMode.get(req));
      return { success: true, ...result };
    } catch (error) {
      return sendManualLinkError(reply, error);
    }
  });

  /**
   * Forced resync of one pair (JFSHD-104): a MANUAL-tier RESYNC_LINK job that `SyncEngine.resyncLink` runs with
   * `forceFieldSync`, in the given direction or, without one, as the rule's resync chooses. A waiting resync job of the
   * pair is returned instead. The link state gates of the push buttons apply (Project Pitfalls §13): a pair in review,
   * with a creation still being recovered or with a record reported missing is refused, and so is a direction whose
   * handler would throw on the pair's pending Jira work or copy its unfinished Jira status. Accepted while paused for maintenance; the job waits (§23).
   */
  fastify.post('/integrations/:id/links/:linkId/resync', async (req: FastifyRequest<{ Params: { id: string; linkId: string } }>, reply: FastifyReply) => {
    const direction = (req.body as { direction?: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA' } | undefined)?.direction;
    const rule = db.getIntegration(req.params.id);
    if (!rule) return reply.code(404).send({ error: 'Integration not found' });
    const link = db.getSyncLinkById(rule.id, req.params.linkId);
    if (!link || link.integrationId !== rule.id) return reply.code(404).send({ error: 'Sync link not found' });
    if (!rule.enabled) return reply.code(400).send({ error: 'Integration is disabled' });
    if (!rule.jiraConnectionId || !rule.freshConnectionId) return reply.code(400).send({ error: 'Integration has no Jira and Freshworks connections assigned' });
    if (direction && rule.direction !== 'BIDIRECTIONAL' && rule.direction !== direction) {
      return reply.code(400).send({ error: 'Integration does not permit the requested sync direction' });
    }
    try {
      if (!syncEngine.getClients(rule.id)) return reply.code(400).send({ error: 'Jira and Freshworks connections are required for resync' });
    } catch (error) {
      if (error instanceof ConnectionUnreadableError) return reply.code(409).send({ error: error.message });
      throw error;
    }
    const metadata = link.metadata;
    if (metadata?.creationRecoveryNeedsReview) {
      return reply.code(409).send({ error: 'The pair is waiting for a creation recovery review; resume it from Freshworks (POST /api/sync/manual with resumeCreationRecovery) instead' });
    }
    if (metadata?.pendingCreationRecovery) return reply.code(409).send({ error: 'The creation of this pair is still being recovered; resync it once the recovery has finished' });
    if (metadata?.missingRemote) return reply.code(409).send({ error: 'A record of this pair was reported missing; push the pair to check both records again, or retire or unlink it' });
    // The Jira -> Freshworks handler throws while a Jira description image repair is pending; Freshworks -> Jira finishes it.
    if (metadata?.pendingJiraDescription && direction !== 'FRESH_TO_JIRA') {
      return reply.code(409).send({ error: 'A Jira description image repair of this pair is pending; resync it with direction FRESH_TO_JIRA, which finishes the repair' });
    }
    // A forced run from Jira would copy the intermediate status of an unfinished transition path to Freshworks (§30). On a
    // JIRA_TO_FRESH rule a run without a direction is one too (resyncLink diverts only rules that sync Freshworks -> Jira);
    // there the next ordinary Jira -> Freshworks run drops the flag.
    if ((metadata?.pendingPostCreate || metadata?.pendingJiraTransition) && (direction ?? rule.direction) === 'JIRA_TO_FRESH') {
      return reply.code(409).send({ error: rule.direction === 'JIRA_TO_FRESH'
        ? 'A Jira status of this pair is still pending; the next scheduled Jira -> Freshworks sync of the pair clears it, then resync it'
        : 'A Jira status of this pair is still being written; resync it without a direction or with FRESH_TO_JIRA' });
    }
    const queued = db.enqueueLinkResync(rule.id, link, direction);
    if (!queued) return reply.code(409).send({ error: 'A resync of this pair in the other direction is already queued' });
    return reply.code(202).send({ success: true, ...queued, ...waitsFor(rule.id) });
  });

  fastify.get('/integrations/:id/ignored-records', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    if (!db.integrationExists(req.params.id)) return reply.code(404).send({ error: 'Integration not found' });
    return { records: db.listIgnoredRecords(req.params.id) };
  });

  fastify.delete('/integrations/:id/ignored-records/:recordId', async (req: FastifyRequest<{ Params: { id: string; recordId: string } }>, reply: FastifyReply) => {
    if (!db.integrationExists(req.params.id)) return reply.code(404).send({ error: 'Integration not found' });
    if (!db.deleteIgnoredRecord(req.params.id, req.params.recordId)) return reply.code(404).send({ error: 'Ignored record not found' });
    return { success: true };
  });
}
