import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ConnectionUnreadableError } from '../../db/database.js';
import { maintenanceHoldOf, maintenanceState } from '../../db/maintenance.js';
import { auditDetails } from '../../services/http/adminAudit.js';
import { redactError, redactMarkers } from '../../services/http/logSafety.js';
import { bulkLinkPairs, type PairRequest } from '../../services/sync/bulkLink.js';
import { connectionReader, linkRow, linkSideState } from '../../services/sync/linkRow.js';
import { linkState } from '../../services/sync/linkSnapshots.js';
import { ManualLinkError, ManualLinkService } from '../../services/sync/manualLinkService.js';
import type { IntegrationRule, LinkDetails } from '../../types/index.js';
import type { ApiContext } from './apiContext.js';
import { positiveId, text } from './bodySchemas.js';

/** Synced issues: the linked pairs, manual and bulk linking, unlink and retire, the resync of one pair, and the ignored records. */
export function registerLinkRoutes(fastify: FastifyInstance, { db, syncEngine, rateLimitPause, now, requestAuthMode, waitsFor }: ApiContext): void {
  const manualLinks = new ManualLinkService(db, syncEngine);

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
      attention: attention ? link => {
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
      const result = await bulkLinkPairs({ db, manualLinks, rateLimitPause }, req.params.id, pairs, link);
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
