import crypto from 'node:crypto';
import type { AppDatabase } from '../../db/database.js';
import type { IntegrationRule } from '../../types/index.js';
import { InlineImageService } from './inlineImageService.js';
import { classifySyncError } from '../queue/errorClassifier.js';
import type { SideEffectIdentity } from './sideEffectRecovery.js';

/** Shared helpers for comment, attachment and subtask delivery: effect identities, completion and failure logging. */

export function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function effectIdentity(kind: string, integrationId: string, linkId: string, sourceId: string | number, marker?: string): SideEffectIdentity {
  return { kind, integrationId, linkId, sourceId: String(sourceId),
    marker: marker || InlineImageService.createSideEffectMarker(kind, integrationId, linkId, sourceId) };
}

export function hasPendingSideEffectMarker(db: AppDatabase, description: string, integrationId: string, linkId: string): boolean {
  const markers = description.match(/\[###jira-sync-hub:effect\|[^\]]+\]/g) || [];
  return markers.some(marker => db.hasSideEffectMarker(integrationId, linkId, marker));
}

export function completeEffect(db: AppDatabase, kind: string, integrationId: string, linkId: string, sourceId: string | number): void {
  db.completeSideEffectIntent(JSON.stringify([kind, integrationId, linkId, String(sourceId)]));
}

export function itemFailure(db: AppDatabase, failures: unknown[], error: unknown, action: 'SYNC_COMMENTS' | 'SYNC_ATTACHMENTS' | 'SYNC_SUBTASK', linkId: string, sourceId: unknown): void {
  failures.push(error);
  const classification = classifySyncError(error);
  // A rate-limited item is delivered when the whole run is retried after the site's pause: not a failure (Project Pitfalls §20).
  if (classification.category === 'RATE_LIMIT') return;
  try {
    db.addLog({ id: crypto.randomUUID(), action, status: 'FAILED', triggerSource: 'POLLING',
      message: `Side-effect delivery failed for link ${linkId}, source ${sourceId}`,
      error: classification.sanitizedMessage });
  } catch { /* Preserve the delivery failure even when the local log cannot be written. */ }
}

/** Markerless deliveries need the target bot identity to filter crash-window echoes. */
export function requireMarkerlessTargetBot(db: AppDatabase, integration: IntegrationRule, target: 'JIRA' | 'FRESH'): void {
  if (integration.technicalSignaturesEnabled !== false) return;
  const jira = integration.jiraConnectionId ? db.getJiraConnectionConfig(integration.jiraConnectionId) : null;
  const fresh = integration.freshConnectionId ? db.getFreshConnectionConfig(integration.freshConnectionId) : null;
  const configured = target === 'JIRA'
    ? Boolean(jira?.serviceAccountId?.trim())
    : Number.isSafeInteger(fresh?.serviceAgentId) && Number(fresh?.serviceAgentId) > 0;
  if (!configured) {
    const setting = target === 'JIRA' ? 'Jira serviceAccountId' : 'Freshworks serviceAgentId';
    throw new Error(`Configure ${setting} for the target bot account before disabling technical signatures, or enable technical signatures`);
  }
}
