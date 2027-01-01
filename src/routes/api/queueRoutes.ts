import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { QUEUE_PRIORITY, QUEUE_TIERS } from '../../db/database.js';
import { readMaintenance } from '../../db/maintenance.js';
import { auditDetails } from '../../services/http/adminAudit.js';
import { redactError } from '../../services/http/logSafety.js';
import { explainWait, queueWaitContext, queueWaitSql } from '../../services/queue/pendingWait.js';
import { recordRefResolver } from '../../services/sync/logRunUrls.js';
import type { QueueListJob } from '../../types/index.js';
import type { ApiContext } from './apiContext.js';

/** The manual sync of one record, and the queue: its list, one job, and the retry and dismissal of failed jobs. */
export function registerQueueRoutes(fastify: FastifyInstance, { db, syncEngine, rateLimitPause, queueWorker, now, waitsFor }: ApiContext): void {
  fastify.post('/sync/manual', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = req.body as { jiraKey?: string; freshTicketId?: number; integrationId?: string; resumeCreationRecovery?: true };

    const jiraProject = body.jiraKey?.replace(/-\d+$/, '').toUpperCase();

    // Records are identified within a connection, so the integration must be known: pick it when exactly one fits.
    if (!body.integrationId) {
      const candidates = db.getAllIntegrations().filter(rule => rule.enabled && rule.jiraConnectionId && rule.freshConnectionId &&
        (jiraProject ? rule.direction !== 'FRESH_TO_JIRA' && rule.jiraProjectKey.toUpperCase() === jiraProject : rule.direction !== 'JIRA_TO_FRESH'));
      // Several rules can match: the one that already links the record is the only sensible target.
      const linked = candidates.length > 1 ? candidates.filter(c => (body.jiraKey
        ? db.getSyncLinkByJiraKey(c.jiraConnectionId!, body.jiraKey)
        : db.getSyncLinkByFreshId(c.freshConnectionId!, Number(body.freshTicketId)))?.integrationId === c.id) : [];
      const chosen = linked.length === 1 ? linked : candidates;
      if (chosen.length !== 1) {
        return reply.code(400).send({ error: `integrationId is required: ${chosen.length ? 'several integrations match' : 'no enabled integration with connections matches'} this record` });
      }
      body.integrationId = chosen[0].id;
    }
    const integration = db.getIntegration(body.integrationId);
    if (!integration) return reply.code(404).send({ error: 'Integration not found' });
    if (!integration.enabled) return reply.code(400).send({ error: 'Integration is disabled' });
    if (!integration.jiraConnectionId || !integration.freshConnectionId) return reply.code(400).send({ error: 'Integration has no Jira and Freshworks connections assigned' });
    if ((body.jiraKey && integration.direction === 'FRESH_TO_JIRA') || (body.freshTicketId && integration.direction === 'JIRA_TO_FRESH')) {
      return reply.code(400).send({ error: 'Integration does not permit the requested sync direction' });
    }
    if (body.jiraKey && jiraProject !== integration.jiraProjectKey.toUpperCase()) {
      return reply.code(400).send({ error: `Jira issue ${body.jiraKey} does not belong to project ${integration.jiraProjectKey} of the selected integration` });
    }
    const link = body.jiraKey ? db.getSyncLinkByJiraKey(integration.jiraConnectionId, body.jiraKey) : db.getSyncLinkByFreshId(integration.freshConnectionId, body.freshTicketId!);
    if (link && link.integrationId !== body.integrationId) return reply.code(409).send({ error: 'Entity is already linked under another integration' });
    if (body.resumeCreationRecovery && !link?.metadata?.creationRecoveryNeedsReview) {
      return reply.code(409).send({ error: 'The selected record does not have a linked creation that needs recovery review' });
    }

    const jobId = crypto.randomUUID();
    auditDetails(req, { resourceId: body.integrationId, summary: { jobId, jiraKey: body.jiraKey, freshTicketId: body.freshTicketId } });
    db.pushQueueJob({
      id: jobId,
      type: 'MANUAL_SYNC',
      payload: body.resumeCreationRecovery && link ? { ...body, linkId: link.id } : body,
      maxAttempts: 3
    });

    return { success: true, jobId, ...waitsFor(body.integrationId) };
  });

  fastify.get('/queue', async (req: FastifyRequest, reply: FastifyReply) => {
    const upper = <T extends readonly [string, ...string[]]>(values: T) => z.string().transform(value => value.toUpperCase()).pipe(z.enum(values));
    const query = z.object({
      status: upper(['FAILED', 'PENDING', 'PROCESSING', 'COMPLETED'] as const).default('FAILED'),
      limit: z.coerce.number().int().min(1).max(200).default(50),
      offset: z.coerce.number().int().min(0).default(0),
      integrationId: z.string().trim().min(1).max(200).optional(),
      tier: upper(QUEUE_TIERS).optional(),
      // What holds a PENDING job now; only PENDING jobs wait.
      hold: upper(['READY', 'MAINTENANCE', 'SCHEDULE', 'RATE_LIMIT', 'CONNECTION', 'RECORD_BUSY', 'RETRY', 'DELAY'] as const).optional()
    }).strict().safeParse(req.query);
    if (!query.success || (query.data.hold && query.data.status !== 'PENDING')) return reply.code(400).send({ error: 'Invalid queue query' });
    const { status, limit, offset, integrationId, tier, hold } = query.data;
    const { rules, invalid } = db.listIntegrations();
    // Every gate is read once for the whole page, the way the worker reads it; nothing here calls a provider.
    const waitContext = status === 'PENDING' ? queueWaitContext({
      db, rules, syncEngine, rateLimitPause, runningKeys: queueWorker?.runningDedupKeys(), now: now()
    }) : null;
    const { jobs, total } = db.listQueueJobs(status, limit, offset, {
      integrationId, priority: tier ? QUEUE_PRIORITY[tier] : undefined, hold, wait: waitContext ? queueWaitSql(waitContext) : undefined
    });
    const ruleInfo = new Map<string, NonNullable<QueueListJob['rule']>>([
      ...rules.map(rule => [rule.id, { name: rule.name, enabled: rule.enabled, unreadable: false }] as const),
      ...invalid.map(rule => [rule.id, { name: rule.name, enabled: rule.enabled, unreadable: true }] as const)
    ]);
    const resolver = recordRefResolver(db);
    return {
      jobs: jobs.map((row): QueueListJob => {
        const { jiraUrl, freshUrl } = resolver.refs(row.integrationId, row.jiraKey, row.freshTicketId);
        // The rule lets the Queue page offer the error hint's fix; the payload itself is never returned.
        return {
          id: row.id, type: row.type as QueueListJob['type'], status: row.status as QueueListJob['status'],
          attempts: row.attempts, maxAttempts: row.maxAttempts, retryBudget: row.retryBudget, lastError: redactError(row.lastError),
          scheduledAt: row.scheduledAt, createdAt: row.createdAt, updatedAt: row.updatedAt, entity: row.entity,
          integrationId: row.integrationId,
          direction: row.direction ?? null, jiraKey: row.jiraKey ?? null, freshTicketId: row.freshTicketId ?? null,
          rule: row.integrationId ? ruleInfo.get(row.integrationId) ?? null : null,
          tier: QUEUE_TIERS.find(name => QUEUE_PRIORITY[name] === row.priority) ?? null,
          lastDeferral: row.deferralReason && row.deferredAt ? { reason: redactError(row.deferralReason) ?? '', at: row.deferredAt } : null,
          jiraUrl, freshUrl,
          ...(waitContext ? { wait: explainWait(row, waitContext) } : {})
        };
      }),
      total
    };
  });

  // `held`: how many of the requeued jobs wait for maintenance; absent when none does.
  fastify.post('/queue/retry-all', async () => {
    const rules = new Map<string | null, number>();
    const result = db.retryFailedJobs(undefined, rules);
    const maintenance = readMaintenance(db, now());
    const held = [...rules].reduce((sum, [id, count]) => sum + (maintenance.holds(id === null ? null : db.getRuleConnections(id)) ? count : 0), 0);
    return { ...result, ...(held && { held }) };
  });

  fastify.post('/queue/:id/retry', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const job = db.getQueueJob(req.params.id);
    if (!job) return reply.code(404).send({ error: 'Queue job not found' });
    if (job.status !== 'FAILED') return reply.code(409).send({ error: 'Only FAILED jobs can be retried' });
    return { ...db.retryFailedJobs([job.id]), ...waitsFor(job.integrationId) };
  });

  fastify.delete('/queue/failed', async (req: FastifyRequest) => {
    const deleted = db.deleteFailedJobs();
    req.log.info({ deleted }, 'Dismissed failed queue jobs');
    return { deleted };
  });

  fastify.delete('/queue/:id', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const job = db.getQueueJob(req.params.id);
    if (!job) return reply.code(404).send({ error: 'Queue job not found' });
    if (job.status !== 'FAILED') return reply.code(409).send({ error: 'Only FAILED jobs can be dismissed' });
    const deleted = db.deleteFailedJobs([job.id]);
    req.log.info({ deleted }, 'Dismissed failed queue jobs');
    return { deleted };
  });

  fastify.get('/queue/jobs/:id', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const job = db.getQueueJob(req.params.id);
    if (!job) return reply.code(404).send({ error: 'Queue job not found' });
    const lastError = redactError(job.lastError);
    return { job: { ...job, lastError } };
  });
}
