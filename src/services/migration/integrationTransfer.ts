import { IntegrationRule } from '../../types/index.js';
import type { z } from 'zod';

export const INTEGRATION_EXPORT_FORMAT = 'jira-fresh-sync-hub/integrations';
export const INTEGRATION_EXPORT_VERSION = 1;
export const MAX_IMPORT_INTEGRATIONS = 200;

export type ExportedIntegration = Omit<IntegrationRule, 'id' | 'createdAt' | 'updatedAt' | 'jiraConnectionId' | 'freshConnectionId'>;

export interface IntegrationExport {
  format: typeof INTEGRATION_EXPORT_FORMAT;
  version: typeof INTEGRATION_EXPORT_VERSION;
  exportedAt: string;
  integrations: ExportedIntegration[];
}

/** Builds the export envelope. Rules hold no credentials; ids, timestamps and connection ids are instance-specific and dropped. */
export function exportIntegrations(rules: IntegrationRule[], now = new Date()): IntegrationExport {
  return {
    format: INTEGRATION_EXPORT_FORMAT,
    version: INTEGRATION_EXPORT_VERSION,
    exportedAt: now.toISOString(),
    integrations: rules.map(({ id: _id, createdAt: _createdAt, updatedAt: _updatedAt, jiraConnectionId: _jira, freshConnectionId: _fresh, ...rest }) => rest)
  };
}

/**
 * Validates an export envelope and returns its rules (still without id/timestamps; `enabled` is whatever the
 * file says and is overridden by the caller). Each item must satisfy `itemSchema` (the POST /api/integrations schema).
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
