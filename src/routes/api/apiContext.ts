import type { FastifyRequest } from 'fastify';
import type { AppDatabase } from '../../db/database.js';
import type { QueueWorker } from '../../services/queue/queueWorker.js';
import type { RateLimitPause } from '../../services/queue/rateLimitPause.js';
import type { SyncEngine } from '../../services/sync/syncEngine.js';
import type { AdminAuthMode, MaintenanceHold } from '../../types/index.js';

/**
 * What the route groups of the management API share. `apiRoutes` builds it once and passes it to plain functions, which
 * add their routes to its own Fastify instance, so its hooks (authentication, body validation, admin audit) apply to them.
 * A service that may be missing is a required key: leaving it out must not compile.
 */
export interface ApiContext {
  db: AppDatabase;
  syncEngine: SyncEngine;
  rateLimitPause: RateLimitPause | undefined;
  queueWorker: QueueWorker | undefined;
  now: () => number;
  /** How the authentication hook let a request in; a route group only reads it. */
  requestAuthMode: Pick<WeakMap<FastifyRequest, AdminAuthMode>, 'get'>;
  /** `maintenance` of an answer to an accepted request: what holds the job it queued; nothing when the job can run. */
  waitsFor: (integrationId: string | null | undefined) => { maintenance?: MaintenanceHold };
}
