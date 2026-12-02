import axios, { type AxiosRequestConfig } from 'axios';
import { createHash } from 'node:crypto';
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { isIP } from 'node:net';
import type { AlertNotification } from '../../types/index.js';
import { AppDatabase, NotificationsUnreadableError } from '../../db/database.js';
import { serializeErrorSafely } from '../http/logSafety.js';
import { sanitizeProviderDetail } from '../queue/errorClassifier.js';
import { type Address, pinnedLookup, resolvePublicAddress } from '../http/attachmentDownloader.js';

export interface AlertDetails {
  title: string;
  message: string;
  entityKey?: string;
  error: string;
  triggerSource?: string;
  /** The job will not be retried (or needs operator action); see notifyOnPermanentFailOnly. */
  permanent?: boolean;
}

export interface AlertServiceDependencies {
  resolve?: (hostname: string) => Promise<Address[]>;
  post?: (url: string, data: unknown, config?: AxiosRequestConfig) => Promise<unknown>;
}

// Redirects are refused: a webhook must not be able to bounce the alert to another host.
const WEBHOOK_REQUEST = { timeout: 10000, maxRedirects: 0 };
const DEDUPE_MS = 120_000;
const WINDOW_MS = 600_000;
const MAX_ALERTS_PER_WINDOW = 10;

// Keep each embed component and the combined text under Discord's limits.
function discordText(value: string | undefined, fallback: string, limit: number): string {
  return (value?.trim() || fallback).slice(0, limit);
}

function discordWebhookUrl(webhookUrl: string): string {
  const url = new URL(webhookUrl);
  url.searchParams.set('wait', 'true');
  return url.toString();
}

function validateWebhookTarget(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid webhook URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('Webhook URL rejected');
  }
  if (process.env.ALLOW_CUSTOM_PROVIDER_HOSTS !== 'true') {
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    const bareHost = host.replace(/^\[|\]$/g, '');
    if (
      parsed.protocol !== 'https:' ||
      isIP(bareHost) !== 0 ||
      !host.includes('.') ||
      host === 'localhost' ||
      ['.localhost', '.local', '.internal'].some(suffix => host.endsWith(suffix))
    ) {
      throw new Error('Webhook URL rejected');
    }
  }
  return parsed;
}

export class AlertService {
  private db: AppDatabase;
  private deps: AlertServiceDependencies;
  private destinations = new Map<string, {
    fingerprint: string; lastAlertTimes: Map<string, number>; windowStart: number; windowCount: number; suppressed: number;
  }>();
  /** What the last failed load of the destinations logged, so it is logged once until they load again. */
  private loadFailure: string | null = null;

  constructor(db: AppDatabase, dependencies: AlertServiceDependencies = {}) {
    this.db = db;
    this.deps = dependencies;
  }

  private async postWebhook(targetUrl: string, payload: unknown): Promise<void> {
    const parsed = validateWebhookTarget(targetUrl);
    const post = this.deps.post ?? ((url: string, data: unknown, config?: AxiosRequestConfig) => axios.post(url, data, config));
    if (process.env.ALLOW_CUSTOM_PROVIDER_HOSTS === 'true') {
      await post(targetUrl, payload, { ...WEBHOOK_REQUEST, proxy: false });
      return;
    }
    const address = await resolvePublicAddress(parsed.hostname, {
      resolve: this.deps.resolve,
      timeoutMs: WEBHOOK_REQUEST.timeout
    });
    const agentOptions = { family: address.family, lookup: pinnedLookup(address) };
    const httpAgent = new HttpAgent(agentOptions);
    const httpsAgent = new HttpsAgent(agentOptions);
    try {
      await post(targetUrl, payload, { ...WEBHOOK_REQUEST, httpAgent, httpsAgent, proxy: false });
    } finally {
      httpAgent.destroy();
      httpsAgent.destroy();
    }
  }

  /** Drop budgets and deduplication for deleted destinations or changed delivery settings. */
  refreshDestinations(): AlertNotification[] {
    const notifications = this.db.getNotifications();
    const ids = new Set(notifications.map(notification => notification.id));
    for (const id of this.destinations.keys()) if (!ids.has(id)) this.destinations.delete(id);
    for (const notification of notifications) {
      const { enabled, channel, webhookUrl, notifyOnFailure, notifyOnPermanentFailOnly } = notification;
      const fingerprint = createHash('sha256').update(JSON.stringify({ enabled, channel, webhookUrl, notifyOnFailure, notifyOnPermanentFailOnly })).digest('hex');
      if (this.destinations.get(notification.id)?.fingerprint !== fingerprint) {
        this.destinations.set(notification.id, { fingerprint, lastAlertTimes: new Map(), windowStart: Date.now(), windowCount: 0, suppressed: 0 });
      }
    }
    return notifications;
  }

  /**
   * The destinations of a failure alert, or [] when they cannot be loaded (saved destinations that cannot be read):
   * an alert never fails its caller, which may rethrow its own error after it (the sync handlers) or not handle a
   * rejection at all (the backup timer). Logged once until they load again; health and the Inbox report it.
   */
  private destinationsForAlert(): AlertNotification[] {
    try {
      const notifications = this.refreshDestinations();
      this.loadFailure = null;
      return notifications;
    } catch (error) {
      const failure = error instanceof NotificationsUnreadableError ? error.message : 'Alert destinations could not be loaded';
      if (this.loadFailure !== failure) {
        this.loadFailure = failure;
        console.error(failure, ...(error instanceof NotificationsUnreadableError ? [] : [serializeErrorSafely(error)]));
      }
      return [];
    }
  }

  /** Queue all matching destinations without waiting for any webhook. Never rejects. */
  async sendFailureAlert(details: AlertDetails): Promise<boolean> {
    const notifications = this.destinationsForAlert();
    details = { ...details, error: sanitizeProviderDetail(details.error) };
    const now = Date.now();
    const dedupeKey = `${details.entityKey || 'global'}:${details.error.substring(0, 50)}`;
    let queued = false;
    for (const config of notifications) {
      if (!config.enabled || !config.webhookUrl || config.notifyOnFailure === false) continue;
      if (config.notifyOnPermanentFailOnly !== false && !details.permanent) continue;
      const state = this.destinations.get(config.id)!;
      const lastSent = state.lastAlertTimes.get(dedupeKey);
      if (lastSent !== undefined && now - lastSent < DEDUPE_MS) continue;
      if (state.lastAlertTimes.size > 500) {
        for (const [key, time] of state.lastAlertTimes) if (now - time >= DEDUPE_MS) state.lastAlertTimes.delete(key);
      }
      let message = details.message;
      if (now - state.windowStart >= WINDOW_MS) {
        if (state.suppressed > 0) message += ` (${state.suppressed} further alerts were suppressed in the previous period.)`;
        state.windowStart = now;
        state.windowCount = 0;
        state.suppressed = 0;
      }
      if (state.windowCount >= MAX_ALERTS_PER_WINDOW) { state.suppressed++; continue; }
      state.windowCount++;
      state.lastAlertTimes.set(dedupeKey, now);
      void this.deliver(config, { ...details, message }, now).then(sent => {
        if (!sent && state.lastAlertTimes.get(dedupeKey) === now) state.lastAlertTimes.delete(dedupeKey);
      });
      queued = true;
    }
    return queued;
  }

  private async deliver(config: { channel: string; webhookUrl: string }, details: AlertDetails, now: number): Promise<boolean> {
    try {
      if (config.channel === 'SLACK') {
        await this.postWebhook(config.webhookUrl, {
          text: `🚨 *Jira ⟷ Freshworks Sync Error: ${details.title}*`,
          attachments: [
            {
              color: '#ef4444',
              title: details.title,
              text: details.message,
              fields: [
                { title: 'Entity', value: details.entityKey || 'N/A', short: true },
                { title: 'Source', value: details.triggerSource || 'SYSTEM', short: true },
                { title: 'Error', value: `\`\`\`${details.error}\`\`\``, short: false }
              ],
              footer: 'Jira ⟷ Freshworks Sync Engine',
              ts: Math.floor(now / 1000)
            }
          ]
        });
      } else if (config.channel === 'TEAMS') {
        await this.postWebhook(config.webhookUrl, {
          '@type': 'MessageCard',
          '@context': 'https://schema.org/extensions',
          themeColor: 'EF4444',
          title: `🚨 ${details.title}`,
          summary: details.title,
          sections: [
            {
              activityTitle: 'Jira ⟷ Freshworks Sync Failure',
              activitySubtitle: new Date().toISOString(),
              facts: [
                { name: 'Entity', value: details.entityKey || 'N/A' },
                { name: 'Source', value: details.triggerSource || 'SYSTEM' },
                { name: 'Error', value: details.error }
              ],
              text: details.message
            }
          ]
        });
      } else if (config.channel === 'DISCORD') {
        await this.postWebhook(discordWebhookUrl(config.webhookUrl), {
          allowed_mentions: { parse: [] },
          embeds: [{
            title: discordText(details.title, 'Sync failure', 256),
            description: discordText(details.message, 'Synchronization failed.', 3000),
            color: 0xef4444,
            fields: [
              { name: 'Entity', value: discordText(details.entityKey, 'N/A', 256), inline: true },
              { name: 'Source', value: discordText(details.triggerSource, 'SYSTEM', 256), inline: true },
              { name: 'Error', value: discordText(details.error, 'Unknown error', 1024) }
            ],
            timestamp: new Date(now).toISOString()
          }]
        });
      } else {
        // Generic Webhook
        await this.postWebhook(config.webhookUrl, {
          event: 'sync_failure',
          title: details.title,
          message: details.message,
          entityKey: details.entityKey,
          triggerSource: details.triggerSource,
          error: details.error,
          timestamp: new Date().toISOString()
        });
      }

      return true;
    } catch {
      return false;
    }
  }

  async sendTestAlert(id?: string): Promise<{ success: boolean; error?: string }> {
    const notifications = this.refreshDestinations();
    const config = id ? notifications.find(notification => notification.id === id) : notifications[0];
    if (!config || !config.webhookUrl) {
      return { success: false, error: 'Webhook URL is not configured' };
    }

    try {
      if (config.channel === 'SLACK') {
        await this.postWebhook(config.webhookUrl, {
          text: '✅ *Jira ⟷ Freshworks Sync Hub: Test notification successful!*',
          attachments: [
            {
              color: '#10b981',
              title: 'Notification Channel Verification',
              text: 'This test message confirms that your Slack Webhook integration is configured correctly.',
              footer: 'Jira ⟷ Freshworks Sync Hub',
              ts: Math.floor(Date.now() / 1000)
            }
          ]
        });
      } else if (config.channel === 'TEAMS') {
        await this.postWebhook(config.webhookUrl, {
          '@type': 'MessageCard',
          '@context': 'https://schema.org/extensions',
          themeColor: '10B981',
          title: '✅ Jira ⟷ Freshworks Sync Hub: Test Alert',
          summary: 'Test Alert Verification',
          sections: [
            {
              activityTitle: 'Webhook Verification',
              activitySubtitle: new Date().toISOString(),
              text: 'This test message confirms that your Microsoft Teams Webhook integration is working properly.'
            }
          ]
        });
      } else if (config.channel === 'DISCORD') {
        await this.postWebhook(discordWebhookUrl(config.webhookUrl), {
          allowed_mentions: { parse: [] },
          embeds: [{
            title: 'Jira ⟷ Freshworks Sync Hub: Test Alert',
            description: 'This test message confirms that your Discord webhook integration is working properly.',
            color: 0x10b981,
            timestamp: new Date().toISOString()
          }]
        });
      } else {
        await this.postWebhook(config.webhookUrl, {
          event: 'test_notification',
          message: 'Test notification sent successfully from Jira ⟷ Freshworks Sync Hub!',
          timestamp: new Date().toISOString()
        });
      }

      return { success: true };
    } catch {
      // HTTP errors can contain the complete webhook URL and its secret token.
      return { success: false, error: 'Webhook delivery failed; check the destination and try again' };
    }
  }
}
