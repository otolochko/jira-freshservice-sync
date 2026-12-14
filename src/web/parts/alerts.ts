import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { NotificationRecord } from '../dto.js';

/** The alert editor's form; the webhook URL or Opsgenie API key of a saved destination is shown masked and sent only when replaced. */
export interface NotificationForm {
  name: string;
  enabled: boolean;
  channel: string;
  webhookUrl: string;
  webhookUrlMasked?: string;
  apiKey: string;
  apiKeyMasked?: string;
  opsgenieRegion: 'US' | 'EU' | 'JSM';
  notifyOnFailure: boolean;
  notifyOnPermanentFailOnly: boolean;
  /** Ticked sync rules; none = failures of every rule. */
  integrationIds: string[];
  includeSystemAlerts: boolean;
  /** GENERIC_WEBHOOK: a new signing secret; blank keeps the saved one. */
  signingSecret: string;
}

/** The Alerts tab: failure-alert destinations (Slack, Teams, Discord, Opsgenie, webhooks), their editor and test sends. */
export function alertsPart(api: ApiClient) {
  return {
    notificationForm: { 
      name: '',
      enabled: false, 
      channel: 'SLACK', 
      webhookUrl: '', 
      apiKey: '',
      opsgenieRegion: 'US',
      notifyOnFailure: true, 
      notifyOnPermanentFailOnly: true,
      integrationIds: [],
      includeSystemAlerts: true,
      signingSecret: ''
    } as NotificationForm,

    notificationRecords: [] as NotificationRecord[],
    notificationLoading: false,
    notificationLoadError: '',
    /** The fixed reason when the saved destinations cannot be read (GET /api/notifications `unreadable`), '' otherwise. */
    notificationsUnreadable: '',
    notificationEditorOpen: false,
    notificationEditingId: null as string | null,
    notificationDeleting: false,
    savedNotificationSettings: '',
    notificationSaving: false,
    notificationTesting: false,

    get notificationBusy(): boolean { return this.notificationLoading || this.notificationSaving || this.notificationTesting || this.notificationDeleting; },

    /** The saved destination the editor edits; null for a new one (or one no longer listed). */
    get notificationEditingRecord(): NotificationRecord | null {
      return this.notificationRecords.find(r => r.id === this.notificationEditingId) || null;
    },

    get notificationSettingsDirty(): boolean {
      return JSON.stringify(this.notificationForm) !== this.savedNotificationSettings;
    },

    notificationChannelIcon(channel: string): string {
      return ({
        SLACK: 'fa-brands fa-slack text-purple-400',
        DISCORD: 'fa-brands fa-discord text-indigo-400',
        TEAMS: 'fa-brands fa-microsoft text-indigo-400',
        TEAMS_WORKFLOW: 'fa-brands fa-microsoft text-indigo-400',
        OPSGENIE: 'icon-bell text-amber-400',
        GENERIC_WEBHOOK: 'icon-link text-slate-400'
      } as Record<string, string>)[channel] || 'icon-link text-slate-400';
    },

    notificationChannelLabel(channel: string): string {
      return ({
        SLACK: 'Slack',
        DISCORD: 'Discord',
        TEAMS: 'Microsoft Teams (Connector, deprecated)',
        TEAMS_WORKFLOW: 'Microsoft Teams (Workflows)',
        OPSGENIE: 'Opsgenie',
        GENERIC_WEBHOOK: 'Generic HTTP Webhook'
      } as Record<string, string>)[channel] || channel;
    },

    notificationRegionLabel(region?: string): string {
      return ({
        US: 'Opsgenie (US)',
        EU: 'Opsgenie (EU)',
        JSM: 'Jira Service Management Operations'
      } as Record<string, string>)[region || 'US'] || 'Opsgenie';
    },

    get notificationWebhookPlaceholder(): string {
      return ({
        SLACK: 'https://hooks.slack.com/services/...',
        DISCORD: 'https://discord.com/api/webhooks/...',
        TEAMS: 'https://outlook.office.com/webhook/...',
        TEAMS_WORKFLOW: 'https://prod-00.westus.logic.azure.com:443/workflows/...',
        GENERIC_WEBHOOK: 'https://example.com/alerts'
      } as Record<string, string>)[this.notificationForm.channel] || 'https://example.com/alerts';
    },

    get notificationWebhookHint(): string {
      return ({
        SLACK: 'Paste the incoming webhook URL from your Slack app.',
        DISCORD: 'In Discord, open Channel Settings → Integrations → Webhooks, then copy the webhook URL.',
        TEAMS: 'Microsoft is retiring Office 365 Connectors. Create a Teams workflow instead and choose Microsoft Teams (Workflows).',
        TEAMS_WORKFLOW: 'In Teams, add the "Send webhook alerts to a channel" workflow to the channel and paste its webhook URL.',
        GENERIC_WEBHOOK: 'Use an endpoint that accepts JSON alert payloads via HTTP POST.'
      } as Record<string, string>)[this.notificationForm.channel] || '';
    },

    /** Whether a rule with this id exists (readable or not). Unknown until the rule list has loaded. */
    notificationRuleExists(id: string): boolean {
      return this.integrations.some(rule => rule.id === id) || this.invalidIntegrations.some(rule => rule.id === id);
    },

    /**
     * The rule checkboxes of the editor: every sync rule, then the ticked ids no rule has any more, so they can be
     * unticked (the server keeps them: a deleted rule's id matches nothing, while an empty list means every rule).
     */
    get notificationRuleOptions(): Array<{ id: string; label: string }> {
      return [
        ...this.integrations.map(rule => ({ id: rule.id, label: rule.name })),
        ...this.invalidIntegrations.map(rule => ({ id: rule.id, label: rule.name + ' (configuration cannot be read)' })),
        ...(this.integrationsLoaded ? this.notificationForm.integrationIds.filter(id => !this.notificationRuleExists(id)).map(id => ({ id, label: 'Deleted rule' })) : [])
      ];
    },

    /** What the ticked rules mean, shown under the checkboxes: no tick is every rule, not none. */
    get notificationRoutingHint(): string {
      const count = this.notificationForm.integrationIds.length;
      return count === 0 ? 'No rule ticked: failures of every sync rule are sent' : 'Only failures of the ' + count + ' ticked ' + (count === 1 ? 'rule' : 'rules') + ' are sent';
    },

    /** The routing line of a saved destination. Ids of deleted rules are not counted once the rule list has loaded. */
    notificationRoutingSummary(record: NotificationRecord): string {
      const ids = this.integrationsLoaded ? record.integrationIds.filter(id => this.notificationRuleExists(id)) : record.integrationIds;
      const rules = record.integrationIds.length === 0 ? 'Every sync rule'
        : ids.length === 0 ? 'No existing sync rule (its rules were deleted)'
          : ids.length + (ids.length === 1 ? ' sync rule' : ' sync rules');
      return rules + ' · ' + (record.includeSystemAlerts ? 'system alerts' : 'no system alerts');
    },

    async fetchNotificationSettings(): Promise<boolean> {
      this.notificationLoading = true;
      this.notificationLoadError = '';
      try {
        const res = await api.request('/api/notifications');
        if (res.status === 401) {
          this.notificationLoadError = '';
          return false;
        }
        const data = await res.json();
        if (!res.ok || !Array.isArray(data.notifications)) throw new Error('Failed to load notifications');
        this.notificationRecords = data.notifications;
        this.notificationsUnreadable = data.unreadable ? String(data.error || 'Alert destinations cannot be read') : '';
        return true;
      } catch (_e) {
        this.notificationLoadError = 'Failed to load notifications.';
        this.notificationsUnreadable = '';
        return false;
      } finally { this.notificationLoading = false; }
    },

    addNotification(): void {
      if (this.notificationBusy || this.notificationsUnreadable) return;
      this.notificationEditingId = null;
      this.notificationForm = { name: '', enabled: false, channel: 'SLACK', webhookUrl: '', webhookUrlMasked: '', apiKey: '', apiKeyMasked: '', opsgenieRegion: 'US', notifyOnFailure: true, notifyOnPermanentFailOnly: true, integrationIds: [], includeSystemAlerts: true, signingSecret: '' };
      this.savedNotificationSettings = JSON.stringify(this.notificationForm);
      this.notificationEditorOpen = true;
      void this.$nextTick(() => this.$refs.notificationName?.focus());
    },

    editNotification(record: NotificationRecord): void {
      if (this.notificationBusy) return;
      this.notificationEditingId = record.id;
      this.notificationForm = { name: record.name, enabled: record.enabled, channel: record.channel, webhookUrl: '', webhookUrlMasked: record.webhookUrlMasked || '', apiKey: '', apiKeyMasked: record.apiKeyMasked || '', opsgenieRegion: record.opsgenieRegion || 'US', notifyOnFailure: record.notifyOnFailure, notifyOnPermanentFailOnly: record.notifyOnPermanentFailOnly, integrationIds: [...record.integrationIds], includeSystemAlerts: record.includeSystemAlerts, signingSecret: '' };
      this.savedNotificationSettings = JSON.stringify(this.notificationForm);
      this.notificationEditorOpen = true;
      void this.$nextTick(() => this.$refs.notificationName?.focus());
    },

    cancelNotification(): void {
      if (this.notificationBusy) return;
      this.notificationEditorOpen = false;
      this.notificationEditingId = null;
      this.notificationForm = { name: '', enabled: false, channel: 'SLACK', webhookUrl: '', webhookUrlMasked: '', apiKey: '', apiKeyMasked: '', opsgenieRegion: 'US', notifyOnFailure: true, notifyOnPermanentFailOnly: true, integrationIds: [], includeSystemAlerts: true, signingSecret: '' };
      this.savedNotificationSettings = JSON.stringify(this.notificationForm);
    },

    async saveNotificationSettings(): Promise<void> {
      if (this.notificationBusy) return;
      this.notificationSaving = true;
      try {
        const form = this.notificationForm;
        const res = await api.request(this.notificationEditingId ? '/api/notifications/' + encodeURIComponent(this.notificationEditingId) : '/api/notifications', {
          method: this.notificationEditingId ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: form.name, enabled: form.enabled, channel: form.channel, ...(form.channel === 'OPSGENIE' ? { webhookUrl: '', apiKey: form.apiKey, opsgenieRegion: form.opsgenieRegion } : { webhookUrl: form.webhookUrl, ...(form.channel === 'GENERIC_WEBHOOK' && { signingSecret: form.signingSecret }) }), notifyOnFailure: form.notifyOnFailure, notifyOnPermanentFailOnly: form.notifyOnPermanentFailOnly, integrationIds: form.integrationIds, includeSystemAlerts: form.includeSystemAlerts })
        });
        const data = await res.json();
        if (!res.ok) {
          const fieldErrors = data.details?.fieldErrors;
          const guidance = { name: 'Enter a notification name of 1 to 120 characters', enabled: 'Alert enabled setting must be true or false', channel: 'Select a valid notification provider', webhookUrl: 'Enter a valid public HTTPS webhook URL', apiKey: 'Enter the API key of an Opsgenie API integration (letters, digits and dashes)', opsgenieRegion: 'Select an Opsgenie region', notifyOnFailure: 'Failure alert setting must be true or false', notifyOnPermanentFailOnly: 'Select a valid alert severity filter', integrationIds: 'Select valid sync rules', includeSystemAlerts: 'System alerts setting must be true or false', signingSecret: 'Enter a signing secret of 16 to 256 printable ASCII characters without spaces' };
          const issues = fieldErrors && typeof fieldErrors === 'object' ? Object.entries(guidance).filter(([field]) => Array.isArray(fieldErrors[field]) && fieldErrors[field].length).map(([, message]) => message) : [];
          // A 409 carries a fixed reason (saved destinations that cannot be read).
          throw new Error(issues.length ? issues.join('. ') : ['Webhook URL is required', 'Opsgenie API key is required', 'Webhook URL is required when notifications are enabled'].includes(data.error) || (res.status === 409 && data.error) ? data.error : 'Failed to save notification');
        }
        this.notificationEditorOpen = false;
        this.notificationEditingId = null;
        // The routing lines call an id without a rule deleted: read the rules as they are now, not as at tab entry.
        void this.fetchIntegrations();
        if (!await this.fetchNotificationSettings()) throw new Error('Notification saved, but could not reload the list. Retry loading.');
        this.notify('Notification saved.');
      } catch (e) { this.notify((e as Error).message, 'error'); }
      finally { this.notificationSaving = false; }
    },

    async deleteNotification(record: NotificationRecord): Promise<void> {
      if (this.notificationBusy) return;
      const lastEnabled = record.enabled && !this.notificationRecords.some(r => r.id !== record.id && r.enabled);
      if (!await this.askConfirm({
        title: 'Delete notification',
        message: 'Delete notification "' + record.name + '"?',
        details: [
          'Channel: ' + this.notificationChannelLabel(record.channel) + (record.channel === 'OPSGENIE' ? ' (' + this.notificationRegionLabel(record.opsgenieRegion) + (record.apiKeyMasked ? ', key ' + record.apiKeyMasked : '') + ')' : record.webhookUrlMasked ? ' (' + record.webhookUrlMasked + ')' : ''),
          ...(lastEnabled ? ['This is the only enabled alert destination: after deleting it, sync failures raise no alerts'] : [])
        ],
        confirmLabel: 'Delete notification',
        tone: 'danger'
      })) return;
      this.notificationDeleting = true;
      try {
        const res = await api.request('/api/notifications/' + encodeURIComponent(record.id), { method: 'DELETE' });
        const data = await res.json();
        if (!res.ok || !data.success) throw new Error(data.error || 'Failed to delete notification');
        if (this.notificationEditingId === record.id) { this.notificationEditorOpen = false; this.notificationEditingId = null; }
        void this.fetchIntegrations();
        if (!await this.fetchNotificationSettings()) throw new Error('Notification deleted, but could not reload the list. Retry loading.');
        this.notify('Notification deleted.');
      } catch (e) { this.notify((e as Error).message, 'error'); }
      finally { this.notificationDeleting = false; }
    },

    /** Replaces saved destinations that cannot be read with none, after a confirmation, so new ones can be added. */
    async discardNotifications(): Promise<void> {
      if (this.notificationBusy) return;
      if (!await this.askConfirm({
        title: 'Discard alert destinations',
        message: 'Discard the saved alert destinations that cannot be read?',
        details: [
          'Their webhook URLs and API keys are lost; add the destinations again afterwards',
          'If the service only lacks the SETTINGS_ENCRYPTION_KEY they were saved with, start it with that key instead'
        ],
        confirmLabel: 'Discard destinations',
        tone: 'danger'
      })) return;
      this.notificationDeleting = true;
      try {
        const res = await api.request('/api/notifications/discard', { method: 'POST' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) {
          // Readable by now (the service was restarted with the key): show what is there instead.
          if (res.status === 409) void this.fetchNotificationSettings();
          throw new Error(data.error || 'Failed to discard alert destinations');
        }
        void this.fetchHealth();
        if (!await this.fetchNotificationSettings()) throw new Error('Alert destinations discarded, but could not reload the list. Retry loading.');
        this.notify('Alert destinations discarded. Add them again.');
      } catch (e) { this.notify((e as Error).message, 'error'); }
      finally { this.notificationDeleting = false; }
    },

    async testNotification(record: NotificationRecord): Promise<void> {
      if (this.notificationBusy || !(record.webhookConfigured || record.apiKeyConfigured) || (this.notificationEditingId === record.id && this.notificationSettingsDirty)) return;
      this.notificationTesting = true;
      try {
        const res = await api.request('/api/notifications/' + encodeURIComponent(record.id) + '/test', { method: 'POST' });
        const data = await res.json();
        if (!res.ok || !data.success) throw new Error(data.error || 'Failed to send test notification');
        this.notify(record.channel === 'OPSGENIE' ? 'Test alert sent to Opsgenie. Close it there after checking.' : 'Test alert sent to the saved webhook. Check your notification channel.');
      } catch (e) { this.notify((e as Error).message, 'error'); }
      finally { this.notificationTesting = false; }
    },
  } satisfies ThisType<App>;
}
