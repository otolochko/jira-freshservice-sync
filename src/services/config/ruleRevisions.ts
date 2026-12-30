import type { IntegrationRule, RevisionKind, RuleChange } from '../../types/index.js';

/** A rule as a revision stores it: the stored rule without `createdAt` and `updatedAt`. Connection ids are kept. */
export type RuleSnapshot = Omit<IntegrationRule, 'createdAt' | 'updatedAt'>;

type RuleSetting = Exclude<keyof IntegrationRule, 'id' | 'createdAt' | 'updatedAt'>;

/**
 * Readable name of every top-level rule setting, in the order of the rule editor's stages (WIZARD_SECTIONS in
 * src/web/parts/wizard/save.ts: General & direction, Features & subtasks, Trigger filters, Status matrix, Priority
 * matrix, Field mappings). The type requires an entry for every setting, so a new rule key needs a label here.
 */
export const RULE_FIELD_LABELS: Record<RuleSetting, string> = {
  enabled: 'Enabled',
  name: 'Rule name',
  slug: 'Config slug',
  jiraConnectionId: 'Jira connection',
  freshConnectionId: 'Freshworks connection',
  jiraProjectKey: 'Jira project',
  jiraIssueType: 'Jira issue type',
  freshTicketType: 'Freshworks ticket type',
  freshDepartmentId: 'Freshworks department',
  freshGroupId: 'Freshworks group',
  freshCompanyId: 'Freshdesk company',
  freshProductId: 'Freshdesk product',
  freshWorkspaceId: 'Freshservice workspace',
  direction: 'Sync direction',
  conflictResolution: 'Conflict resolution',
  pollingIntervalSeconds: 'Polling interval',
  resyncChecks: 'Resync checks',
  linkedSweep: 'Linked-record sweep',
  workingOnWeekends: 'Working on weekends',
  workingHoursFrom: 'Working hours from',
  workingHoursTo: 'Working hours to',
  scheduleTimezone: 'Schedule time zone',
  workingDays: 'Working days',
  holidayDates: 'Holiday dates',
  syncComments: 'Sync comments',
  syncInternalNotes: 'Sync internal notes',
  syncAttachments: 'Sync attachments',
  syncInlineImages: 'Sync inline images',
  syncOnlyPublicAttachments: 'Only public attachments',
  pairingCommentEnabled: 'Pairing comment',
  technicalSignaturesEnabled: 'Technical signatures',
  jiraUnflaggedCommentVisibility: 'Visibility of unflagged Jira comments',
  onRemoteDelete: 'When a record is deleted',
  remoteDeleteClose: 'Close after a deletion',
  onCommentDelete: 'When a comment is deleted',
  jiraCustomFieldForTicketId: 'Jira field for the ticket ID',
  freshCustomFieldForIssueKey: 'Freshworks field for the issue key',
  issueLinking: 'Issue linking',
  userSync: 'User mapping',
  subtaskSync: 'Sub-task sync',
  titleTemplates: 'Title templates',
  commentHeaderTemplates: 'Comment header templates',
  labelTagFilter: 'Labels and tags filter',
  triggerFilters: 'Trigger filters',
  filterJiraJql: 'Jira JQL filter',
  statusMappings: 'Status mappings',
  freshResolveFields: 'Freshworks resolve fields',
  freshBypassMandatoryOnResolve: 'Bypass mandatory fields on resolve',
  jiraTransitionFields: 'Jira transition fields',
  jiraTransitionPaths: 'Jira transition paths',
  freshClosedStatuses: 'Freshworks closed statuses',
  priorityMappings: 'Priority mappings',
  fieldMappings: 'Field mappings'
};

/** Keys a diff never reports: identity and timestamps. */
const IGNORED_KEYS = new Set(['id', 'createdAt', 'updatedAt']);

/** The value with object keys sorted and null or undefined object entries dropped (undefined ≡ null); arrays keep their order. */
function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(item => item === undefined ? null : canonicalValue(item));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined && item !== null) out[key] = canonicalValue(item);
    }
    return out;
  }
  return value === undefined ? null : value;
}

/** Stable JSON of a value for comparison: sorted keys, null and undefined treated alike. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value));
}

/** Items of `from` that `to` lacks, counted by canonical JSON (a list may hold the same item twice). */
function missingItems(from: unknown[], to: unknown[]): unknown[] {
  const left = new Map<string, number>();
  for (const item of to) left.set(canonicalJson(item), (left.get(canonicalJson(item)) ?? 0) + 1);
  return from.filter(item => {
    const key = canonicalJson(item);
    const count = left.get(key) ?? 0;
    if (count > 0) { left.set(key, count - 1); return false; }
    return true;
  });
}

/**
 * The top-level settings that differ between two rule snapshots, in the editor's order (unknown keys after, by name).
 * `id`, `createdAt` and `updatedAt` are ignored; a missing value equals null. Pure: no database, no clock.
 */
export function diffRuleSnapshots(before: Partial<RuleSnapshot> | null, after: Partial<RuleSnapshot> | null): RuleChange[] {
  const a = (before ?? {}) as Record<string, unknown>;
  const b = (after ?? {}) as Record<string, unknown>;
  const known = Object.keys(RULE_FIELD_LABELS);
  const extra = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(key => !known.includes(key)).sort();
  const changes: RuleChange[] = [];
  for (const field of [...known, ...extra]) {
    if (IGNORED_KEYS.has(field)) continue;
    if (canonicalJson(a[field]) === canonicalJson(b[field])) continue;
    const change: RuleChange = { field, label: RULE_FIELD_LABELS[field as RuleSetting] ?? field, before: a[field] ?? null, after: b[field] ?? null };
    if (Array.isArray(a[field]) || Array.isArray(b[field])) {
      const from = Array.isArray(a[field]) ? a[field] as unknown[] : [];
      const to = Array.isArray(b[field]) ? b[field] as unknown[] : [];
      change.added = missingItems(to, from);
      change.removed = missingItems(from, to);
    }
    changes.push(change);
  }
  return changes;
}

/**
 * The one-line summary of a revision. An update names its changed settings, or says Enabled/Disabled when that is the
 * only change; `changes` is null when the previous configuration is unknown (no earlier readable revision).
 */
export function revisionSummary(kind: RevisionKind, changes: RuleChange[] | null, restoredVersion?: number): string {
  switch (kind) {
    case 'BASELINE': return 'Recorded at upgrade';
    case 'CREATE': return 'Created';
    case 'IMPORT': return 'Imported';
    case 'APPLY': return changes?.length ? `Applied: ${changes.map(change => change.label).join(', ')}` : 'Applied';
    case 'DELETE': return 'Deleted';
    case 'ROLLBACK': return `Rolled back to v${restoredVersion}`;
    case 'UPDATE':
      if (!changes) return 'Updated';
      if (changes.length === 1 && changes[0].field === 'enabled') return changes[0].after ? 'Enabled' : 'Disabled';
      return changes.length ? `Changed: ${changes.map(change => change.label).join(', ')}` : 'Saved without changes';
  }
}
