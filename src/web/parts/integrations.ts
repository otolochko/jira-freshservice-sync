import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { IntegrationListResponse, IntegrationRule, IntegrationSummary, InvalidIntegration } from '../dto.js';
import { plural } from './confirm.js';

/** Last and next poll of a rule row (texts), from the health report's polling rows of the directions the rule polls. */
export interface RulePolling {
  /** "never", relative time ("5m ago") or "—" before the first health report. */
  last: string;
  /** Local date and time of the last completed cycle, '' when none. */
  lastTitle: string;
  /** "due", "in 2m", "paused" (maintenance) or "—" (disabled, no connections, no health report yet). */
  next: string;
  /** The last cycle of a direction failed (enabled rules only). */
  failed: boolean;
  /** The errors of the failed directions, one per line. */
  error: string;
  /** An active rule has a polled direction whose last cycle was partial: discovery is behind and continues from its checkpoint. */
  catchingUp: boolean;
  /** Names the earliest checkpoint of the directions catching up, '' when none is. */
  catchingUpTitle: string;
}

/** Compact time until an instant: "in 40s", "in 5m", "in 3h", "in 2d". */
function untilLabel(ms: number): string {
  const s = Math.max(1, Math.ceil(ms / 1000));
  if (s < 60) return 'in ' + s + 's';
  if (s < 3600) return 'in ' + Math.floor(s / 60) + 'm';
  if (s < 86400) return 'in ' + Math.floor(s / 3600) + 'h';
  return 'in ' + Math.floor(s / 86400) + 'd';
}

/** The Integrations tab: the rule list, enable/disable, delete, resync, Poll Now, row telemetry, and the manual sync of one record. */
export function integrationsPart(api: ApiClient) {
  return {
    integrationsLoaded: false,
    integrations: [] as IntegrationRule[],
    /** Linked pairs and deletable queue jobs per rule id (GET /api/integrations `summary`). */
    integrationSummary: {} as Record<string, IntegrationSummary>,
    /** Rows of GET /api/integrations `invalid`: shown only to be deleted. */
    invalidIntegrations: [] as InvalidIntegration[],
    pollNowBusy: {} as Record<string, boolean>,
    manualSyncKey: '',
    manualSyncSource: 'jira' as 'jira' | 'fresh',
    manualSyncError: '',
    manualSyncIntegrationId: '',
    isManualSyncing: false,
    get manualSyncIntegrations(): IntegrationRule[] {
      return this.integrations.filter(i => i.enabled && i.jiraConnectionId && i.freshConnectionId);
    },
    /** The manual sync names a rule that is no longer among the eligible ones (shown as "Unavailable rule"). */
    get manualSyncRuleUnavailable(): boolean {
      return !!this.manualSyncIntegrationId && !this.manualSyncIntegrations.some(rule => rule.id === this.manualSyncIntegrationId);
    },

    /** A change of the manual sync's source: the typed key and the error no longer apply. */
    clearManualSyncKey(): void {
      this.manualSyncKey = '';
      this.manualSyncError = '';
    },

    /** The summary of a rule row, zero counts when GET /api/integrations carried none for it. */
    ruleSummaryOf(id: string): IntegrationSummary {
      return this.integrationSummary[id] || { links: 0, pendingJobs: 0, failedJobs: 0, currentVersion: null };
    },

    /** Loads the rules and their summary; false when the request failed (the lists keep what they had). */
    async fetchIntegrations(): Promise<boolean> {
      try {
        const res = await api.request('/api/integrations');
        if (!res.ok) return false;
        const data = await res.json() as Partial<IntegrationListResponse>;
        this.integrations = data.integrations || [];
        this.integrationsLoaded = true;
        this.integrationSummary = data.summary || {};
        this.invalidIntegrations = data.invalid || [];
        this.applyRuleOrganization(data.folders, data.organization);
        if (!this.integrations.some(i => i.id === this.migrationForm.integrationId)) {
          this.migrationForm.integrationId = this.integrations[0]?.id || '';
        }
        if (this.manualSyncIntegrationId && !this.manualSyncIntegrations.some(i => i.id === this.manualSyncIntegrationId)) {
          // A background rule reload must never silently switch a draft to Auto on another site.
          if (this.$refs?.manualSyncDialog?.open) {
            this.manualSyncError = 'This rule is no longer available. Choose a different rule or Auto.';
          } else {
            this.manualSyncIntegrationId = '';
          }
        }
        return true;
      } catch (e) {
        console.error('Failed to load integrations', e);
        return false;
      }
    },

    async toggleIntegration(item: IntegrationRule): Promise<void> {
      if (!item.enabled && (!item.jiraConnectionId || !item.freshConnectionId)) {
        this.notify('Assign a Jira connection and a Freshworks connection (Edit) before enabling this integration rule.', 'error');
        return;
      }
      const previous = item.enabled;
      item.enabled = !previous;
      try {
        const res = await api.request('/api/integrations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(item)
        });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Failed to update integration status');
        await this.fetchStats();
      } catch (e) {
        item.enabled = previous;
        this.notify((e as Error).message, 'error');
      }
      await this.fetchIntegrations();
    },

    async deleteIntegration(id: string): Promise<void> {
      // The summary is reloaded first, so the counts are those of the moment the question opens; a failed reload gives
      // the uncounted wording instead of older numbers.
      const fresh = await this.fetchIntegrations();
      const rule = this.integrations.find(i => i.id === id);
      // A row whose configuration cannot be parsed is not a rule row; the server deletes it without parsing it.
      const invalid = rule ? undefined : this.invalidIntegrations.find(i => i.id === id);
      const counts = fresh ? this.integrationSummary[id] : undefined;
      // What AppDatabase.deleteIntegration removes, directly or through its foreign keys; counted when the reload carried the summary.
      const details = [
        ...(rule ? ['Rule: ' + rule.name + (rule.enabled ? ' (enabled)' : ' (disabled)')] : []),
        ...(invalid ? ['Rule: ' + invalid.name + ' (configuration cannot be read)'] : []),
        ...(counts ? [
          plural(counts.links, 'synced pair') + (counts.links === 1 ? ' is' : ' are') + ' removed (the Jira issues and Freshworks tickets stay), with their sub-task, comment and attachment records',
          counts.pendingJobs + ' pending and ' + counts.failedJobs + ' failed queue jobs are deleted',
          'Deleted: its creation intents, side-effect reservations and ignored records'
        ] : [
          'Deleted: its synced pairs with their sub-task, comment and attachment records',
          'Deleted: its queued and failed sync jobs, creation intents, side-effect reservations and ignored records'
        ]),
        'Deleted: its migration history and polling checkpoints',
        'Kept: the Jira issues and Freshworks tickets themselves, and the audit logs',
        'Kept: the rule\'s change history, with the deletion as its last revision'
      ];
      if (!await this.askConfirm({
        title: 'Delete integration rule',
        message: 'Are you sure you want to delete this integration rule?',
        details,
        confirmLabel: 'Delete rule',
        tone: 'danger'
      })) return;
      try {
        const res = await api.request('/api/integrations/' + id, { method: 'DELETE' });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Failed to delete integration rule');
        this.notify('Integration rule removed');
      } catch (e) {
        this.notify((e as Error).message, 'error');
      }
      await this.fetchIntegrations();
      await this.fetchConnections();
      await this.fetchStats();
    },

    /** Resync of every linked pair of the rule, after a confirmation that counts the pairs (reloaded first, like Delete). */
    async resyncIntegration(id: string): Promise<void> {
      const fresh = await this.fetchIntegrations();
      const rule = this.integrations.find(i => i.id === id);
      const counts = fresh ? this.integrationSummary[id] : undefined;
      if (!await this.askConfirm({
        title: 'Resync linked records',
        message: 'Resync every linked pair of ' + (rule ? rule.name : 'this rule') + '?',
        details: [
          'Queues one background resync job per synced pair' + (counts ? ': ' + plural(counts.links, 'pair') : ''),
          'Each job compares both records and writes the differences to Jira or Freshworks under the rule\'s conflict policy',
          'Jobs run at background priority, after the normal sync work'
        ],
        confirmLabel: 'Resync'
      })) return;
      this.notify('Queuing resync of linked records...', 'info');
      try {
        const res = await api.request('/api/integrations/' + id + '/resync', { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Resync failed');
        this.notify(`Resync queued: ${data.queued} linked records` + (data.alreadyQueued > 0 ? ` (${data.alreadyQueued} already queued)` : '')
          + (data.maintenance ? '. ' + this.heldNote(data.maintenance) : ''), data.maintenance ? 'info' : 'success');
        await this.fetchStats();
      } catch (e) {
        this.notify((e as Error).message, 'error');
      }
    },

    /** Why Poll Now is not offered for the rule (the button's title), '' when it is. The server checks the same and more. */
    pollNowBlocked(item: IntegrationRule): string {
      if (this.maintenancePaused) return 'Sync is paused for maintenance; resume it to poll';
      const held = this.ruleWindows(item.id);
      if (held.length) return held.map(window => this.windowBlockText(window)).join('; ');
      if (!item.enabled) return 'The rule is disabled; enable it to poll';
      if (!item.jiraConnectionId || !item.freshConnectionId) return 'Assign a Jira connection and a Freshworks connection (Edit) to poll';
      return '';
    },

    /**
     * Poll Now: asks the server to poll the rule on the scheduler's next look instead of waiting for its interval. The
     * server refuses outside the operating hours, while the sites are rate limited or sync is paused, and answers
     * `running` when a cycle of the rule is running (one more follows it) and `coalesced` when a request was already
     * pending (it still runs once). Health is read once more a little later, so the row's last and next poll move without
     * another timer. Asked for confirmation first, so a misclick polls nothing.
     */
    async pollIntegrationNow(item: IntegrationRule): Promise<void> {
      if (this.pollNowBusy[item.id]) return;
      if (!await this.askConfirm({
        title: 'Poll now',
        message: 'Poll ' + item.name + ' now?',
        details: [
          'Looks for changes in Jira and Freshworks now instead of waiting for the polling interval',
          'Changes it finds are queued and written to the other side as usual'
        ],
        confirmLabel: 'Poll now'
      })) return;
      this.pollNowBusy = { ...this.pollNowBusy, [item.id]: true };
      try {
        const res = await api.request('/api/integrations/' + encodeURIComponent(item.id) + '/poll', { method: 'POST' });
        const data = await res.json().catch(() => ({}));
        // Outside the operating hours the refusal carries the start of the next window (ISO), shown as the dates are.
        if (!res.ok) throw new Error((data.error || 'Poll request failed') + (Number.isFinite(Date.parse(data.nextAvailable)) ? '. Next window: ' + this.formatDate(data.nextAvailable) : ''));
        this.notify(data.running ? 'A poll of ' + item.name + ' is running; another one follows right after it'
          : data.coalesced ? 'A poll of ' + item.name + ' is already requested; it runs as soon as polling reaches it'
            : 'Poll requested for ' + item.name);
        setTimeout(() => void this.fetchHealth(), 5000);
      } catch (e) {
        this.notify((e as Error).message, 'error');
      } finally {
        this.pollNowBusy = { ...this.pollNowBusy, [item.id]: false };
      }
    },

    /**
     * Last and next poll of a rule row from `health.polling` (refreshed every 16 s on every tab): the latest completed
     * cycle and the earliest next run of the directions the rule polls, a direction's run held until its site's rate limit
     * ends. A direction not polled yet is due. The operating hours are not evaluated here (the row shows them).
     */
    rulePolling(item: IntegrationRule): RulePolling {
      const health = this.health;
      const directions: string[] = item.direction === 'BIDIRECTIONAL' ? ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] : [item.direction];
      const rows = (health?.polling || []).filter(p => p.integrationId === item.id && directions.includes(p.direction));
      const completed = rows.map(p => Date.parse(p.lastCompletedAt ?? '')).filter(t => !Number.isNaN(t));
      const lastIso = completed.length ? new Date(Math.max(...completed)).toISOString() : '';
      const active = item.enabled && !!item.jiraConnectionId && !!item.freshConnectionId;
      const errors = active ? rows.filter(p => p.lastError).map(p => this.directionLabel(p.direction) + ': ' + p.lastError) : [];
      let next = '—';
      if (health && active) {
        if (this.ruleHeld(item.id)) next = 'paused';
        else {
          const runs = directions.map(direction => {
            const run = Date.parse(rows.find(p => p.direction === direction)?.nextRunAt ?? '') || 0;
            const connectionId = direction === 'JIRA_TO_FRESH' ? item.jiraConnectionId : item.freshConnectionId;
            const limit = (health.rateLimits || []).find(r => r.connectionId === connectionId);
            return Math.max(run, limit ? Date.parse(limit.pausedUntil) || 0 : 0);
          });
          const wait = Math.min(...runs) - Date.now();
          next = wait > 0 ? untilLabel(wait) : 'due';
        }
      }
      const behind = active ? rows.filter(p => p.coverage === 'CATCHING_UP') : [];
      const cursors = behind.map(p => Date.parse(p.cursor ?? '')).filter(t => !Number.isNaN(t));
      const catchingUpTitle = behind.length ? 'Discovery is catching up: changes are discovered up to '
        + (cursors.length ? this.formatDate(new Date(Math.min(...cursors)).toISOString()) : 'an unknown point') + '; the next cycle continues from there' : '';
      return { last: !health ? '—' : lastIso ? this.healthAgo(lastIso) : 'never', lastTitle: lastIso ? this.formatDate(lastIso) : '',
        next, failed: errors.length > 0, error: errors.join('\n'), catchingUp: behind.length > 0, catchingUpTitle };
    },

    getIntegrationName(id: string | null | undefined): string {
      const match = this.integrations.find(i => i.id === id) || this.invalidIntegrations.find(i => i.id === id);
      return match ? match.name : (id ? id.substring(0, 8) : 'Unknown');
    },

    async triggerManualSync(): Promise<void> {
      if (this.isManualSyncing || !this.manualSyncKey.trim()) return;
      if (this.manualSyncIntegrationId && this.$refs?.manualSyncDialog?.open && !this.manualSyncIntegrations.some(i => i.id === this.manualSyncIntegrationId)) {
        this.manualSyncError = 'This rule is no longer available. Choose a different rule or Auto.';
        return;
      }
      this.manualSyncError = '';
      const isFreshId = this.manualSyncSource === 'fresh';
      const key = this.manualSyncKey.trim().toUpperCase();
      if (isFreshId && (!/^[1-9]\d*$/.test(key) || !Number.isSafeInteger(Number(key)))) {
        this.manualSyncError = 'Enter a positive Freshworks ticket ID, such as 105.';
        return;
      }
      if (!isFreshId && !/^[A-Z][A-Z0-9_]*-\d+$/.test(key)) {
        this.manualSyncError = 'Enter a Jira issue key, such as SD-42.';
        return;
      }
      const integrationPart = this.manualSyncIntegrationId ? { integrationId: this.manualSyncIntegrationId } : {};

      this.isManualSyncing = true;
      try {
        const res = await api.request('/api/sync/manual', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(isFreshId
            ? { freshTicketId: Number(key), ...integrationPart }
            : { jiraKey: key, ...integrationPart })
        });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Failed to enqueue manual sync');
        const { maintenance } = await res.json().catch(() => ({}));
        this.$refs?.manualSyncDialog?.close();
        if (maintenance) this.notify('Manual sync job queued. ' + this.heldNote(maintenance), 'info');
        else this.notify('Manual sync job queued successfully!');
        this.manualSyncKey = '';
        setTimeout(() => {
          void this.fetchLogs();
          void this.fetchStats();
        }, 1500);
      } catch (e) {
        this.manualSyncError = (e as Error).message;
        if (!this.$refs?.manualSyncDialog?.open) this.notify(this.manualSyncError, 'error');
      } finally {
        this.isManualSyncing = false;
      }
    },
  } satisfies ThisType<App>;
}
