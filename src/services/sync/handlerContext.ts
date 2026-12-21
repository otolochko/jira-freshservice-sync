import type { AppDatabase } from '../../db/database.js';
import type { JiraClient } from '../jira/jiraClient.js';
import type { FreshClient } from '../freshservice/freshClient.js';
import type { AlertService } from '../notifications/alertService.js';
import type { FreshTicket, IntegrationRule, JiraIssue, SyncLog } from '../../types/index.js';
import type { InlineImageService } from './inlineImageService.js';
import { classifySyncError } from '../queue/errorClassifier.js';
import { currentTrace } from '../trace/traceContext.js';

/** Why a lock key blocks a run, and who held or released it when known (a debug trace shows it; never part of the message). */
export interface RecordBusyDetail {
  /** `held`: another run holds the key now. `released`: another run released it after this run read the record. */
  reason: 'held' | 'released';
  holderRunId?: string;
  holderTraceId?: string;
}

/** What an event handler needs to talk to the two systems of one integration. */
export interface IntegrationClients {
  jiraClient: JiraClient;
  freshClient: FreshClient;
  /** Identity of a Jira issue is its key within this connection. */
  jiraConnectionId: string;
  /** Identity of a Freshworks ticket is its id within this connection. */
  freshConnectionId: string;
}

export interface JiraResourceSyncOptions {
  allowDescriptionImageSync?: boolean;
  isCreate?: boolean;
}

/** What the event handlers need from the engine that owns locks, clients and resource dispatch. */
export interface SyncHandlerContext {
  db: AppDatabase;
  alertService: AlertService;
  inlineImageService: InlineImageService;
  getClients(integrationId: string): IntegrationClients | null;
  acquireLock(key: string): boolean;
  releaseLock(key: string): void;
  /** A mark of the lock state now; pass it to `lockBusySince` later. */
  lockMark(): number;
  /** True while `key` is held, or when it was released after `mark` was taken. */
  lockBusySince(key: string, mark: number): boolean;
  /** Why `lockBusySince` is true (held now or released since `mark`, and by which run) for a debug trace; null when it is false. */
  lockBusyDetail?(key: string, mark: number): RecordBusyDetail | null;
  syncJiraResources(issue: JiraIssue, jiraKey: string, freshId: number, linkId: string, jira: JiraClient, fresh: FreshClient, integration: IntegrationRule, triggerSource?: SyncLog['triggerSource'], options?: JiraResourceSyncOptions): Promise<void>;
  syncFreshResources(ticket: FreshTicket, jiraKey: string, linkId: string, jira: JiraClient, fresh: FreshClient, integration: IntegrationRule, triggerSource?: SyncLog['triggerSource']): Promise<void>;
}

/** Logs a non-fatal failure that is intentionally not propagated; the message is sanitized. */
export function warnSwallowed(action: string, target: string, error: unknown): void {
  const message = `${action} failed for ${target}: ${classifySyncError(error).sanitizedMessage}`;
  console.warn(`[SyncEngine] ${message}`);
  currentTrace()?.warn(`Not propagated: ${message}`, error);
}
