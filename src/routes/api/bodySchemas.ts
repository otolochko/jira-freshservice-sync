import { isIP } from 'node:net';
import { z } from 'zod';
import { MAX_RULE_TAGS, folderNameProblem, normalizeFolderName, normalizeRuleTag, normalizeRuleTags, ruleTagProblem } from '../../services/config/ruleOrganization.js';
import { PAIRS_PER_REQUEST } from '../../services/sync/bulkLink.js';
import { conditionRefusal, mappingCondition } from '../../services/sync/fieldMapping.js';
import { isValidTimeZone, isValidDateKey, canonicalTimeZoneCase, MAX_HOLIDAY_DATES } from '../../services/sync/scheduleHelper.js';
import { templatePlaceholders } from '../../services/sync/textTemplate.js';
import type { ExportedRuleOrganization, IntegrationRule } from '../../types/index.js';

const directionSchema = z.enum(['BIDIRECTIONAL', 'JIRA_TO_FRESH', 'FRESH_TO_JIRA']);
export const text = z.string().trim().min(1);
const optionalText = z.preprocess(value => value === null ? undefined : value, z.string().trim().optional());
export const positiveId = z.union([z.number(), z.string().regex(/^\d+$/)]).transform(Number).pipe(z.number().int().positive());
export const optionalId = z.preprocess(value => value === null || value === '' ? undefined : value, positiveId.optional());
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
export const integrationSchema = z.object({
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
export const importItemSchema = integrationSchema.extend({ organization: exportedOrganizationSchema.optional() });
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

/**
 * Body of a 400 validation response. `flatten()` groups issues by the first path segment only, so everything
 * inside `config` collapses into one key; `fields` adds the full path (`config.baseUrl`) for each failing field.
 * `formErrors` and `fieldErrors` are kept as they were.
 */
export function validationDetails(error: z.ZodError) {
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
export const applyItemSchema = importItemSchema.extend({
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
export const connectionUpdateSchemas = {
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
/**
 * The body schemas of the POST and PUT routes, keyed by the route path as registered under /api. The preValidation hook of
 * api.ts finds a schema by that text, so it does not check the body of a route without a key here (Project Pitfalls §59).
 */
export const bodySchemas: Record<string, z.ZodTypeAny> = {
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
