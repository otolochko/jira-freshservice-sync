import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ConnectionUnreadableError, connectionSiteKey, connectionTargetKey, type UnreadableConnection } from '../../db/database.js';
import { FreshClient } from '../../services/freshservice/freshClient.js';
import { ConnectionDiagnosticsError, diagnoseConnection, type ConnectionDiagnosticsInput } from '../../services/health/connectionDiagnostics.js';
import { auditDetails } from '../../services/http/adminAudit.js';
import { JiraClient } from '../../services/jira/jiraClient.js';
import type { Connection, ConnectionDependencies, FreshConfig, JiraConfig } from '../../types/index.js';
import type { ApiContext } from './apiContext.js';
import { connectionUpdateSchemas, validationDetails } from './bodySchemas.js';

/** Connections: the named Jira sites and Freshworks accounts, what depends on them, their test and their read-only diagnostics. */
export function registerConnectionRoutes(fastify: FastifyInstance, { db, syncEngine, rateLimitPause, now }: ApiContext): void {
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
      return await diagnoseConnection({ db, syncEngine, rateLimitPause, now }, req.params.id,
        (req.body ?? {}) as ConnectionDiagnosticsInput);
    } catch (error) {
      if (error instanceof ConnectionDiagnosticsError) return reply.code(error.statusCode).send({ error: error.message });
      throw error;
    }
  });
}
