import { IntegrationRule, type ExportedRuleOrganization } from '../../types/index.js';
import type { z } from 'zod';

export const INTEGRATION_EXPORT_FORMAT = 'jira-fresh-sync-hub/integrations';
export const INTEGRATION_EXPORT_VERSION = 1;
export const MAX_IMPORT_INTEGRATIONS = 200;

/**
 * A rule as exported. Connection ids are instance-specific: the export names the rule's connections instead
 * (`jiraConnectionName`, `freshConnectionName`), which only `POST /api/integrations/apply` reads. `organization` is the
 * rule's folder (by name) and tags (JFSHD-179), which are not part of the rule: always exported; a file without it (an
 * older export) imports a rule without folder and tags, and an apply of it keeps the stored ones.
 */
export type ExportedIntegration = Omit<IntegrationRule, 'id' | 'createdAt' | 'updatedAt' | 'jiraConnectionId' | 'freshConnectionId'> &
  { jiraConnectionName?: string; freshConnectionName?: string; organization?: ExportedRuleOrganization };

export interface IntegrationExport {
  format: typeof INTEGRATION_EXPORT_FORMAT;
  version: typeof INTEGRATION_EXPORT_VERSION;
  exportedAt: string;
  integrations: ExportedIntegration[];
}

/**
 * Builds the export envelope. Rules hold no credentials; ids, timestamps and connection ids are instance-specific and
 * dropped. `connectionNames` (connection id → name) names each assigned connection of a rule; `organization` (rule id →
 * folder name and tags) gives each rule's `organization`, none when it has no entry.
 */
export function exportIntegrations(rules: IntegrationRule[], connectionNames: ReadonlyMap<string, string> = new Map(), now = new Date(),
  organization: ReadonlyMap<string, ExportedRuleOrganization> = new Map()): IntegrationExport {
  return {
    format: INTEGRATION_EXPORT_FORMAT,
    version: INTEGRATION_EXPORT_VERSION,
    exportedAt: now.toISOString(),
    integrations: rules.map(({ id, createdAt: _createdAt, updatedAt: _updatedAt, jiraConnectionId, freshConnectionId, ...rest }) => {
      const jiraConnectionName = jiraConnectionId ? connectionNames.get(jiraConnectionId) : undefined;
      const freshConnectionName = freshConnectionId ? connectionNames.get(freshConnectionId) : undefined;
      return { ...rest, ...(jiraConnectionName ? { jiraConnectionName } : {}), ...(freshConnectionName ? { freshConnectionName } : {}),
        organization: organization.get(id) ?? { folder: null, tags: [] } };
    })
  };
}

/**
 * Validates an export envelope and returns its rules (still without id/timestamps; `enabled` is whatever the
 * file says and is overridden by the caller). Each item must satisfy `itemSchema` (the POST /api/integrations schema,
 * which drops the connection names; apply extends it to keep them and to require a slug).
 */
export function parseIntegrationExport(input: unknown, itemSchema: z.ZodType): ExportedIntegration[] {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new Error('Import body must be a JSON object');
  const body = input as Record<string, unknown>;
  if (body.format !== INTEGRATION_EXPORT_FORMAT) throw new Error(`Unsupported format; expected "${INTEGRATION_EXPORT_FORMAT}"`);
  if (body.version !== INTEGRATION_EXPORT_VERSION) throw new Error(`Unsupported integration export version ${String(body.version).slice(0, 40)}`);
  const items = body.integrations;
  if (!Array.isArray(items) || items.length === 0) throw new Error('integrations must be a non-empty array');
  if (items.length > MAX_IMPORT_INTEGRATIONS) throw new Error(`At most ${MAX_IMPORT_INTEGRATIONS} integrations can be imported at once`);
  return items.map((item, index) => {
    const result = itemSchema.safeParse(item);
    if (!result.success) {
      const issue = result.error.issues[0];
      const path = issue.path.length ? issue.path.join('.') : '(item)';
      throw new Error(`Integration #${index + 1} (index ${index}) is invalid at ${path}: ${issue.message}`);
    }
    const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, jiraConnectionId: _jira, freshConnectionId: _fresh, ...rest } = result.data as Record<string, unknown>;
    return rest as ExportedIntegration;
  });
}

/** The first slug that two rules of a file share, with the 1-based positions of both; null when every slug is distinct. */
export function duplicateSlug(items: Array<{ slug?: string | null }>): { slug: string; first: number; second: number } | null {
  const seen = new Map<string, number>();
  for (const [index, item] of items.entries()) {
    if (!item.slug) continue;
    const first = seen.get(item.slug);
    if (first !== undefined) return { slug: item.slug, first: first + 1, second: index + 1 };
    seen.set(item.slug, index);
  }
  return null;
}
