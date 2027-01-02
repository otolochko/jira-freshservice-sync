import Fastify from 'fastify';
import path from 'node:path';
import fs from 'node:fs';
import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';

import { AppDatabase } from './db/database.js';
import { retentionOptions, tracePurgeConfig } from './db/retention.js';
import { TraceStore } from './db/traceStore.js';
import { heldRuleIds, isHeldForMaintenance, readMaintenance } from './db/maintenance.js';
import { BackupService, BackupInProgressError } from './db/backup.js';
import { SyncEngine } from './services/sync/syncEngine.js';
import { QueueWorker, queueConcurrency } from './services/queue/queueWorker.js';
import { RateLimitPause } from './services/queue/rateLimitPause.js';
import { MigrationEngine } from './services/migration/migrationEngine.js';
import { AlertService } from './services/notifications/alertService.js';
import { PollingService } from './services/polling/pollingService.js';
import { MetadataCheckService } from './services/health/metadataCheckService.js';
import { apiRoutes } from './routes/api.js';
import { registerDashboardRoutes } from './routes/dashboard.js';
import { safeErrorHandler, safeLoggerOptions, serializeErrorSafely } from './services/http/logSafety.js';
import { applySecurityHeaders } from './services/http/securityHeaders.js';
import { managementTokenDigest } from './services/http/sessionAuth.js';
import { appVersion } from './services/health/appVersion.js';
import { flushOpenTracesSync, installTraceExitFlush } from './services/trace/traceContext.js';

dotenv.config({ quiet: true }); // newer dotenv prints a banner that would break JSON logs

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const SHUTDOWN_DRAIN_MS = 60_000;
const DB_PATH = process.env.DB_PATH || './data/sync.db';

/** Parses `TRUST_PROXY` so `'false'` / `'0'` / empty disable proxy trust and `'true'` enables it. */
function parseTrustProxy(raw?: string): boolean | string {
  const value = raw?.trim();
  if (!value || value.toLowerCase() === 'false' || value === '0') return false;
  if (value.toLowerCase() === 'true') return true;
  return value;
}

async function bootstrap() {
  if (process.env.ALLOW_INSECURE_LOCAL === 'true') {
    if (!['127.0.0.1', '::1', 'localhost'].includes(HOST)) {
      throw new Error('ALLOW_INSECURE_LOCAL requires HOST=127.0.0.1, ::1, or localhost');
    }
  } else if (!process.env.MANAGEMENT_API_TOKEN?.trim()) {
    throw new Error('Set MANAGEMENT_API_TOKEN before starting the service');
  }
  // Behind a reverse proxy, TRUST_PROXY makes req.ip the real client (used by the failed-auth limiter).
  const fastify = Fastify({
    trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
    logger: {
      level: process.env.LOG_LEVEL || 'info',
      ...safeLoggerOptions,
      transport:
        process.env.NODE_ENV !== 'production'
          ? {
              target: 'pino-pretty',
              options: { colorize: true }
            }
          : undefined
    }
  });

  fastify.setErrorHandler(safeErrorHandler);
  applySecurityHeaders(fastify);
  // The drain starts when the last connection is closed. One whose request was still running at the signal would stay open for
  // 72 more seconds if the client keeps it, so its answer closes it (a download that had begun has already sent its headers).
  let shuttingDown = false;
  fastify.addHook('onSend', async (_req, reply, payload) => {
    if (shuttingDown) reply.header('connection', 'close');
    return payload;
  });
  if ((process.env.MANAGEMENT_API_TOKEN?.trim().length ?? 0) > 0 && process.env.MANAGEMENT_API_TOKEN!.trim().length < 32) {
    fastify.log.warn('MANAGEMENT_API_TOKEN is shorter than 32 characters; use a longer random value');
  }

  // Database & Services
  const db = new AppDatabase(DB_PATH, { encryptionKey: process.env.SETTINGS_ENCRYPTION_KEY, previousEncryptionKey: process.env.SETTINGS_ENCRYPTION_KEY_PREVIOUS });
  // After the open: a start refused for a previous key without a current one must not also report plaintext storage.
  if (!process.env.SETTINGS_ENCRYPTION_KEY?.trim()) {
    fastify.log.warn('SETTINGS_ENCRYPTION_KEY is not set; provider credentials are stored unencrypted');
  }
  if (db.rotatedSecrets) {
    fastify.log.info({ reencrypted: db.rotatedSecrets }, 'Encryption key rotation complete: the stored credentials that were encrypted with SETTINGS_ENCRYPTION_KEY_PREVIOUS are now encrypted with SETTINGS_ENCRYPTION_KEY; remove SETTINGS_ENCRYPTION_KEY_PREVIOUS');
  } else if (db.rotatedSecrets === 0) {
    fastify.log.info('SETTINGS_ENCRYPTION_KEY_PREVIOUS is set, but no stored credential is encrypted with it; remove it');
  }
  const managementToken = process.env.MANAGEMENT_API_TOKEN?.trim();
  if (managementToken) {
    db.purgeExpiredSessions(Date.now(), managementTokenDigest(managementToken));
  }
  // Debug traces (Project Pitfalls §48): their own file next to the database. A store that cannot be opened disables
  // tracing for this process and never stops the start; open sessions are flushed when the process exits.
  let traceStore: TraceStore | undefined;
  try {
    traceStore = TraceStore.open(DB_PATH);
  } catch (err) {
    traceStore = undefined;
    fastify.log.warn({ err }, 'Debug trace store could not be opened; tracing is off');
  }
  // The configured size cap before the first write: the write-triggered size check must never evict against a default.
  traceStore?.setMaxMb(tracePurgeConfig(db).maxMb);
  installTraceExitFlush();
  const traceSink = traceStore?.enabled ? traceStore : undefined;
  if (traceStore && !traceStore.enabled) fastify.log.warn('Debug trace store could not be opened; tracing is off');
  const alertService = new AlertService(db);
  const backupService = new BackupService(db);
  backupService.cleanupTemp();
  const rateLimitPause = new RateLimitPause();
  const syncEngine = new SyncEngine(db, alertService, rateLimitPause, { traceSink });
  // The stored maintenance pause and windows, read on every check so a change or a window's bound applies at once and survives restarts.
  const isPaused = (integrationId?: string) => isHeldForMaintenance(db, integrationId);
  const maintenance = readMaintenance(db);
  if (maintenance.pause.paused) {
    fastify.log.warn({ since: maintenance.pause.since }, 'Sync is paused for maintenance: polling, the queue worker and historical migrations hold until it is resumed');
  }
  for (const { id, connectionId, startsAt, endsAt, resumeMode } of maintenance.windows) {
    fastify.log.warn({ window: { id, connectionId, startsAt, endsAt, resumeMode } }, 'A maintenance window is in effect: polling, the queue worker and historical migrations of its rules hold until it ends');
  }
  const queueWorker = new QueueWorker(db, syncEngine, alertService, undefined, { isPaused, heldRules: () => heldRuleIds(db), concurrency: queueConcurrency(), traceSink }, rateLimitPause);
  const migrationEngine = new MigrationEngine(db, syncEngine, rateLimitPause, { isPaused });
  const pollingService = new PollingService(db, syncEngine, {
    onRepeatedFailure: async (integrationId, direction, error) => {
      await alertService.sendFailureAlert({ title: 'Polling discovery repeatedly failed',
        message: `${direction} discovery failed three consecutive times; checkpoint retained.`,
        entityKey: integrationId, integrationId, triggerSource: 'POLLING', error, permanent: true });
    },
    isPaused,
    traceSink
  }, rateLimitPause);

  const metadataChecks = new MetadataCheckService({ db, syncEngine, rateLimitPause, isPaused });

  // Routes
  await fastify.register(apiRoutes, { prefix: '/api', db, migrationEngine, alertService, syncEngine, backupService, rateLimitPause, queueWorker, pollingService, traceStore, metadataChecks });

  // Static Assets / Session-Gated Dashboard UI
  const publicDir = path.resolve(__dirname, '../public');
  if (fs.existsSync(publicDir)) {
    await registerDashboardRoutes(fastify, { db, publicDir, managementToken });
  }

  const runRetention = () => {
    try {
      const purged = db.purgeExpired(retentionOptions(db));
      const purgedSessions = db.purgeExpiredSessions(Date.now(), managementToken ? managementTokenDigest(managementToken) : undefined);
      if (purged.completedJobs + purged.failedJobs + purged.logs + purged.creationIntents + purgedSessions > 0) {
        fastify.log.info({ purged: { ...purged, sessions: purgedSessions } }, 'Retention purge completed');
      }
    } catch (err) {
      fastify.log.error({ err }, 'Retention purge failed');
    }
    // Asynchronous (batches that yield); its own failure is only logged.
    try {
      void traceStore?.purge(tracePurgeConfig(db))
        .then(result => {
          if (result.expired + result.evicted > 0) fastify.log.info({ traces: result }, 'Debug trace purge completed');
        })
        .catch(err => fastify.log.error({ err }, 'Debug trace purge failed'));
    } catch (err) {
      fastify.log.error({ err }, 'Debug trace purge failed');
    }
  };
  const retentionStartup = setTimeout(runRetention, 60_000).unref();
  const retentionTimer = setInterval(runRetention, 3600_000).unref();

  const runScheduledBackup = async () => {
    try {
      // Inside the try: a filesystem error here must not become an unhandled rejection (fatal shutdown).
      if (!backupService.isDue()) return;
      const entry = await backupService.create();
      fastify.log.info({ backup: entry.name }, 'Database backup created');
    } catch (err) {
      if (err instanceof BackupInProgressError) return;
      fastify.log.error({ err }, 'Database backup failed');
      void alertService.sendFailureAlert({ title: 'Database backup failed', message: 'The scheduled database backup could not be written.',
        entityKey: 'database-backup', triggerSource: 'BACKUP', error: err instanceof Error ? err.message : String(err), permanent: true });
    }
  };
  const backupStartup = setTimeout(() => void runScheduledBackup(), 120_000).unref();
  const backupTimer = setInterval(() => void runScheduledBackup(), 600_000).unref();

  // One due rule per minute, about once a day each (Project Pitfalls §53).
  const metadataTimer = setInterval(() => {
    metadataChecks.runDue().catch(err => fastify.log.error({ err: serializeErrorSafely(err) }, 'Settings check of a rule failed'));
  }, 60_000).unref();

  // Stop accepting requests before draining background work and closing SQLite.
  fastify.addHook('onClose', async () => {
    clearTimeout(retentionStartup);
    clearInterval(retentionTimer);
    clearTimeout(backupStartup);
    clearInterval(backupTimer);
    clearInterval(metadataTimer);
    // Every queue slot stops claiming at once (the stop's synchronous part), so no job starts unpaced or eats the drain.
    const queueDrained = queueWorker.stop();
    rateLimitPause.stop(); // requests still in flight are no longer paced, so the drain is not held up
    await pollingService.stop();
    await Promise.all([queueDrained, migrationEngine.stop(), metadataChecks.stop()]);
    await backupService.idle(); // closing SQLite during an online backup would break it
    db.close();
    // A session still open after the drain (a hung job) is written as INTERRUPTED while the store is open.
    flushOpenTracesSync();
    traceStore?.close();
  });
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void queueWorker.stop(); // Not only in onClose, which waits for the last connection: the forced exit would cut a job claimed meanwhile.
    try {
      await fastify.close();
    } catch (err) {
      fastify.log.error(err);
      process.exitCode = 1;
    }
  };
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    // eslint-disable-next-line @typescript-eslint/no-misused-promises -- Node ignores the returned promise; shutdown() handles its own errors
    process.on(signal, async () => {
      if (shuttingDown) return;
      fastify.log.info({ signal }, 'Draining background work');
      // A hung queue job would otherwise hold shutdown until the 15-min queue watchdog; startup recovery
      // requeues PROCESSING jobs and creation markers cover in-flight creations.
      setTimeout(() => {
        fastify.log.warn('Drain did not finish within 60 s; exiting');
        process.exit(1);
      }, SHUTDOWN_DRAIN_MS).unref();
      await shutdown();
    });
  }
  for (const event of ['unhandledRejection', 'uncaughtException'] as const) {
    // eslint-disable-next-line @typescript-eslint/no-misused-promises -- Node ignores the returned promise; handler is the last-resort fatal path
    process.on(event, async (err) => {
      fastify.log.fatal({ err }, event);
      process.exitCode = 1;
      // The process is in an unknown state: never let a stuck drain keep it alive.
      setTimeout(() => process.exit(1), 10_000).unref();
      // Before shutdown, which closes the SQLite that holds the destinations. Best effort: the forced exit above
      // may cut the delivery, and a rejection must not raise another unhandledRejection.
      alertService.sendFailureAlert({ title: 'Sync server crashed', message: `An ${event} stopped the sync server; it is shutting down.`,
        entityKey: 'server-process', triggerSource: 'SYSTEM', error: String(err), permanent: true }).catch(() => {});
      await shutdown();
    });
  }

  try {
    await fastify.listen({ port: PORT, host: HOST });
    queueWorker.start();
    pollingService.start();
    fastify.log.info(appVersion(), 'Sync Hub version');
    fastify.log.info(`🚀 Sync server listening at http://${HOST}:${PORT}`);
  } catch (err) {
    fastify.log.error(err);
    await fastify.close();
    process.exitCode = 1;
  }
}

bootstrap().catch(err => {
  console.error(err.message);
  process.exitCode = 1;
});
