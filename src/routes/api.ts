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
import { AppDatabase, ConnectionUnreadableError, LegacyLinkConflictError, RuleFolderNameTakenError, RuleFolderNotFoundError } from '../db/database.js';
import type { RevisionContext, RecordedRevision } from '../db/database.js';
import { adminActor, auditDetails, registerAdminAudit, type AuditIdentity } from '../services/http/adminAudit.js';
import { diffRuleSnapshots, type RuleSnapshot } from '../services/config/ruleRevisions.js';
import { organizationChanges, type NamedRuleOrganization } from '../services/config/ruleOrganization.js';
import { logRetention, traceRetention, tracePurgeConfig } from '../db/retention.js';
import type { TraceStore } from '../db/traceStore.js';
import { maintenanceHoldOf, maintenanceRefusal, maintenanceState, maintenanceWindows, setMaintenancePaused } from '../db/maintenance.js';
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
import { exportMigrationItems } from '../services/migration/migrationExport.js';
import { importExternalConfig, externalConfigWarnings } from '../services/migration/externalConfigImporter.js';
import { duplicateSlug, exportIntegrations, parseIntegrationExport, type ExportedIntegration } from '../services/migration/integrationTransfer.js';
import { RULE_TEMPLATES } from '../services/setup/ruleTemplates.js';
import { allowedValueLabels, freshFieldOptions, freshProductChoices, isFreshCustom, freshStatusChoices, suggestFieldMappings, suggestPriorityMappings, suggestStatusMappings } from '../services/setup/autoMapping.js';
import { classifySyncError, ERROR_CATEGORIES } from '../services/queue/errorClassifier.js';
import { recordRefResolver } from '../services/sync/logRunUrls.js';
import { exportLogs } from '../services/http/logExport.js';
import { exportTraces, integrationNamer, renderTraceFile } from '../services/trace/traceExport.js';
import type { TraceRecordContextDeps } from '../services/trace/traceRecordContext.js';
import { appVersion } from '../services/health/appVersion.js';
import { PreviewTargetMissingError, previewRule } from '../services/sync/rulePreview.js';
import { listPreviewRecords, previewRecords, PreviewPausedError, type BulkRecordsRequest } from '../services/sync/bulkPreview.js';
import { checkRouting, RoutingCheckError } from '../services/sync/routingCheck.js';
import { MetadataCheckError, MetadataCheckService } from '../services/health/metadataCheckService.js';
import { buildHealthReport } from '../services/health/healthReport.js';
import { inboxDetails, inboxDetailsWithJobGroups, inboxJobGroupPage, inboxSummary, type InboxErrorHandler } from '../services/health/inbox.js';
import { serializeErrorSafely } from '../services/http/logSafety.js';
import { SiteRateLimitedError } from '../services/http/metadataList.js';
import { METRICS_CONTENT_TYPE, renderMetrics } from '../services/health/metrics.js';
import { applyRateLimit, rateLimitedConnections, type RateLimitPause } from '../services/queue/rateLimitPause.js';
import type { QueueWorker } from '../services/queue/queueWorker.js';
import type { PollingService } from '../services/polling/pollingService.js';
import type { IntegrationClients } from '../services/sync/handlerContext.js';
import { isWithinSchedule } from '../services/sync/scheduleHelper.js';
import { IntegrationRule, Connection, FreshConfig, NotificationConfig, AlertNotification,
  type JiraCreateMetaResult, type JqlTestResult, type RulePreviewResult, type AdminAuthMode, type IntegrationRevision, type IntegrationRevisionsPage, type MigrationItemsPage,
  type AdminAuditPage, type IntegrationApplyItem, type IntegrationApplyResponse, type RuleOrganization,
  type ExportedRuleOrganization, type IntegrationListResponse,
  type MaintenanceWindow, type MaintenanceWindowRequest, type MaintenanceWindowsResponse } from '../types/index.js';
import type { ApiContext } from './api/apiContext.js';
import { applyItemSchema, bodySchemas, importItemSchema, integrationSchema, optionalId, text, validationDetails } from './api/bodySchemas.js';
import { registerConnectionRoutes } from './api/connectionRoutes.js';
import { dailyStatsCache } from './api/dailyStatsCache.js';
import { registerLinkRoutes } from './api/linkRoutes.js';
import { blankAsAbsent, logFilterShape, parseLogBound, toLogFilters, toTraceFilters, traceFilterShape } from './api/queryFilters.js';
import { registerQueueRoutes } from './api/queueRoutes.js';
import { buildIntegrationRule } from './api/ruleBody.js';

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

/** What both bulk preview routes take: a saved rule's id or a draft, and the direction. */
type BulkPreviewBody = { integrationId?: string; rule?: Parameters<typeof buildIntegrationRule>[0]; direction: 'JIRA_TO_FRESH' | 'FRESH_TO_JIRA' };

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

  // --- What the route groups in api/ share ---
  const waitsFor: ApiContext['waitsFor'] = integrationId => {
    const hold = integrationId ? maintenanceHoldOf(db, integrationId, now()) : null;
    return hold ? { maintenance: hold } : {};
  };
  const context: ApiContext = { db, syncEngine, rateLimitPause: opts.rateLimitPause, queueWorker: opts.queueWorker, now, requestAuthMode, waitsFor };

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

  // Per-day sync_logs aggregates (UTC), zero-filled, oldest first. All dashboards share one count.
  const dailyStats = dailyStatsCache(days => db.getDailyStats(days), now);
  fastify.get('/stats/daily', async (req: FastifyRequest<{ Querystring: { days?: string } }>, reply: FastifyReply) => {
    const query = z.object({ days: z.coerce.number().int().min(1).max(90).default(14) }).safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: 'Invalid stats query' });
    return { days: dailyStats(query.data.days) };
  });

  // Queue jobs finished per UTC hour over the last 24 hours (COMPLETED and FAILED), zero-filled, oldest first.
  fastify.get('/stats/queue-hourly', async () => ({ hours: db.getQueueHourlyStats(24) }));

  // --- Connections: named Jira sites and Freshworks accounts ---
  registerConnectionRoutes(fastify, context);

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
    if (existing) syncEngine.initializeMappingSignatures?.(existing.id, rule);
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
      const result = await syncEngine.enqueueResync(req.params.id);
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

  // --- Manual sync, queue, links ---
  registerQueueRoutes(fastify, context);
  registerLinkRoutes(fastify, context);
}
