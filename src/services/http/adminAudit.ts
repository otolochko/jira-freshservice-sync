import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppDatabase } from '../../db/database.js';
import type { AdminAuthMode } from '../../types/index.js';
import { serializeErrorSafely } from './logSafety.js';

/** Who made an administrative request, as the audit log and rule revisions record it. */
export interface AuditIdentity {
  authMode: AdminAuthMode;
  actor: string;
}

/**
 * The actor of a request: `session:<first 8 hex of the session's token hash>` (never any part of the raw cookie, which
 * is a credential), `management-token` for a bearer request (every bearer client shares one token), `insecure-local`.
 */
export function adminActor(authMode: AdminAuthMode, sessionHash?: string): string {
  if (authMode === 'bearer') return 'management-token';
  if (authMode === 'insecure_local') return 'insecure-local';
  return sessionHash ? `session:${sessionHash.slice(0, 8)}` : 'session';
}

/** The audit action and resource type of one mutation route; the resource id is the `:id` path parameter unless the handler sets one. */
export interface AuditedRoute {
  action: string;
  resourceType: string | null;
}

/**
 * Every mutation route of the management API (`METHOD /path` as registered under `/api`). A test enumerates the
 * registered routes and fails when a non-GET route is neither here nor in READ_ONLY_POSTS.
 */
export const AUDITED_ROUTES: Readonly<Record<string, AuditedRoute>> = {
  'POST /login': { action: 'session.login', resourceType: 'session' },
  'POST /logout': { action: 'session.logout', resourceType: 'session' },
  'POST /connections': { action: 'connection.create', resourceType: 'connection' },
  'PUT /connections/:id': { action: 'connection.update', resourceType: 'connection' },
  'DELETE /connections/:id': { action: 'connection.delete', resourceType: 'connection' },
  'POST /settings/notifications': { action: 'settings.notifications.update', resourceType: 'settings' },
  'POST /settings/retention': { action: 'settings.retention.update', resourceType: 'settings' },
  'POST /settings/trace-retention': { action: 'settings.trace_retention.update', resourceType: 'settings' },
  'POST /settings/maintenance': { action: 'settings.maintenance.update', resourceType: 'settings' },
  'POST /settings/maintenance/windows': { action: 'maintenance_window.create', resourceType: 'maintenance_window' },
  'PUT /settings/maintenance/windows/:id': { action: 'maintenance_window.update', resourceType: 'maintenance_window' },
  'POST /settings/maintenance/windows/:id/end': { action: 'maintenance_window.end', resourceType: 'maintenance_window' },
  'POST /settings/backup': { action: 'settings.backup.update', resourceType: 'settings' },
  'POST /backups': { action: 'backup.create', resourceType: 'backup' },
  'POST /notifications/discard': { action: 'notification.discard', resourceType: 'notification' },
  'POST /notifications': { action: 'notification.create', resourceType: 'notification' },
  'PUT /notifications/:id': { action: 'notification.update', resourceType: 'notification' },
  'DELETE /notifications/:id': { action: 'notification.delete', resourceType: 'notification' },
  'POST /integrations/import': { action: 'integration.import', resourceType: 'integration' },
  'POST /integrations/import/external': { action: 'integration.import_external', resourceType: 'integration' },
  'POST /integrations/apply': { action: 'integration.apply', resourceType: 'integration' },
  'POST /integrations': { action: 'integration.save', resourceType: 'integration' },
  'DELETE /integrations/:id': { action: 'integration.delete', resourceType: 'integration' },
  'POST /integrations/:id/revisions/:version/rollback': { action: 'integration.rollback', resourceType: 'integration' },
  'PUT /integrations/:id/organization': { action: 'integration.organize', resourceType: 'integration' },
  'POST /rule-folders': { action: 'rule_folder.create', resourceType: 'rule_folder' },
  'PUT /rule-folders/:id': { action: 'rule_folder.rename', resourceType: 'rule_folder' },
  'DELETE /rule-folders/:id': { action: 'rule_folder.delete', resourceType: 'rule_folder' },
  'POST /integrations/:id/resync': { action: 'integration.resync', resourceType: 'integration' },
  'POST /integrations/:id/poll': { action: 'integration.poll', resourceType: 'integration' },
  'POST /integrations/:id/metadata-check': { action: 'integration.metadata_check', resourceType: 'integration' },
  'POST /integrations/:id/creation-intents/resolve': { action: 'creation_intent.resolve', resourceType: 'integration' },
  'POST /integrations/:id/creation-intents/reject': { action: 'creation_intent.reject', resourceType: 'integration' },
  'POST /integrations/:id/links': { action: 'link.create', resourceType: 'integration' },
  'POST /integrations/:id/links/bulk': { action: 'link.bulk_create', resourceType: 'integration' },
  'DELETE /integrations/:id/links/:linkId': { action: 'link.retire', resourceType: 'integration' },
  'POST /integrations/:id/links/:linkId/unlink': { action: 'link.unlink', resourceType: 'integration' },
  'POST /integrations/:id/links/:linkId/resync': { action: 'link.resync', resourceType: 'integration' },
  'POST /integrations/:id/reconcile-links': { action: 'link.reconcile', resourceType: 'integration' },
  'DELETE /integrations/:id/ignored-records/:recordId': { action: 'ignored_record.delete', resourceType: 'integration' },
  'POST /migration/start': { action: 'migration.start', resourceType: 'migration' },
  'POST /migration/pause/:id': { action: 'migration.pause', resourceType: 'migration' },
  'POST /migration/resume/:id': { action: 'migration.resume', resourceType: 'migration' },
  'POST /migration/retry-failed/:id': { action: 'migration.retry_failed', resourceType: 'migration' },
  'POST /migration/cancel/:id': { action: 'migration.cancel', resourceType: 'migration' },
  'DELETE /migration/tasks/:id': { action: 'migration.delete', resourceType: 'migration' },
  'POST /migration/tasks/:id/delete': { action: 'migration.delete', resourceType: 'migration' },
  'POST /migration/clear': { action: 'migration.clear', resourceType: 'migration' },
  'POST /sync/manual': { action: 'sync.manual', resourceType: 'integration' },
  'POST /queue/retry-all': { action: 'queue.retry_all', resourceType: 'queue_job' },
  'POST /queue/:id/retry': { action: 'queue.retry', resourceType: 'queue_job' },
  'DELETE /queue/failed': { action: 'queue.dismiss_failed', resourceType: 'queue_job' },
  'DELETE /queue/:id': { action: 'queue.dismiss', resourceType: 'queue_job' }
};

/** POST routes that change nothing stored (tests, dry runs, previews, suggestions): never audited. */
export const READ_ONLY_POSTS: ReadonlySet<string> = new Set([
  'POST /connections/:id/test',
  'POST /connections/:id/diagnostics',
  'POST /settings/maintenance/windows/preview',
  'POST /notifications/test',
  'POST /notifications/:id/test',
  'POST /jira/jql/test',
  'POST /integrations/auto-map',
  'POST /integrations/:id/preview',
  'POST /integrations/preview-draft',
  'POST /integrations/preview-bulk/records',
  'POST /integrations/preview-bulk',
  'POST /integrations/routing-check',
  'POST /integrations/:id/links/bulk/check',
  'POST /integrations/apply/dry-run',
  'POST /migration/dry-run'
]);

/** Details a handler adds to its request's audit entry. `summary` must be built from allowlisted fields only, never from the body. */
export interface AuditDetails {
  resourceId?: string | null;
  summary?: Record<string, unknown> | null;
}

const requestDetails = new WeakMap<FastifyRequest, AuditDetails>();

/** Adds details to the audit entry of this request (merged with earlier ones; a later summary key wins). */
export function auditDetails(req: FastifyRequest, details: AuditDetails): void {
  const next: AuditDetails = { ...requestDetails.get(req) };
  if (details.resourceId !== undefined) next.resourceId = details.resourceId;
  if (details.summary !== undefined) next.summary = details.summary === null ? null : { ...next.summary, ...details.summary };
  requestDetails.set(req, next);
}

/** `METHOD /path` of a request's route, without the `/api` prefix; null for a request no route matched. */
export function routeKey(req: Pick<FastifyRequest, 'method' | 'routeOptions'>): string | null {
  const url = req.routeOptions.url;
  return url ? `${req.method} ${url.replace(/^\/api(?=\/|$)/, '')}` : null;
}

/**
 * Registers the one `onResponse` hook that writes the audit entry of every authenticated mutation request, whatever
 * its status (the status is the outcome). Requests without an identity (refused by the auth hook, a failed login) and
 * GET, HEAD, OPTIONS and READ_ONLY_POSTS requests are not recorded. The hook never throws and never changes the response.
 */
export function registerAdminAudit(fastify: FastifyInstance, db: AppDatabase, identityOf: (req: FastifyRequest) => AuditIdentity | undefined): void {
  fastify.addHook('onResponse', async (req, reply) => {
    try {
      if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
      const identity = identityOf(req);
      const key = routeKey(req);
      if (!identity || !key || READ_ONLY_POSTS.has(key)) return;
      // A route missing from the table is still recorded, under its route key.
      const route = AUDITED_ROUTES[key] ?? { action: key, resourceType: null };
      const params = (req.params ?? {}) as Record<string, unknown>;
      const details = requestDetails.get(req) ?? {};
      // Path parameters besides the resource id (a link id, a revision version) are ids, never secrets.
      const otherParams = Object.fromEntries(Object.entries(params).filter(([name, value]) => name !== 'id' && typeof value === 'string'));
      const summary = details.summary === null ? null : { ...otherParams, ...details.summary };
      db.addAdminAudit({
        actor: identity.actor,
        authMode: identity.authMode,
        action: route.action,
        resourceType: route.resourceType,
        resourceId: details.resourceId !== undefined ? details.resourceId : typeof params.id === 'string' ? params.id : null,
        summary: summary && Object.keys(summary).length ? summary : null,
        outcome: reply.statusCode,
        ipAddress: req.ip ?? null
      });
    } catch (err) {
      req.log.error({ err: serializeErrorSafely(err) }, 'Admin audit entry could not be written');
    }
  });
}
