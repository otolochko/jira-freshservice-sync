import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { BackupStatus, PollingState } from '../dto.js';

/** The Settings tab: maintenance pause, scheduled-sync status, log retention and database backups. */
export function settingsPart(api: ApiClient) {
  return {
    pollingStates: [] as PollingState[],

    retentionForm: { logsDays: 30, source: 'default' } as { logsDays: number; source: string },
    isSavingRetention: false,
    backupState: { config: { enabled: true, intervalHours: 24, keep: 7 }, supported: true, downloadAllowed: false, directory: '', running: false, lastError: null, backups: [] } as BackupStatus,
    backupForm: { enabled: true, intervalHours: 24, keep: 7 },
    isSavingBackup: false,
    isCreatingBackup: false,
    maintenanceBusy: false,

    async fetchPollingStatus(): Promise<void> {
      try {
        const res = await api.request('/api/polling/status');
        if (res.ok) this.pollingStates = (await res.json()).states || [];
      } catch (e) { console.error('Failed to load polling status', e); }
    },

    /** The heading of a polling status row: the rule's name (its id when no rule has it) and the direction. */
    pollingStateTitle(state: PollingState): string {
      const rule = this.integrations.find(i => i.id === state.integrationId);
      return ((rule && rule.name) || state.integrationId) + ' · ' + state.direction;
    },

    async fetchRetentionSettings(): Promise<void> {
      try {
        const res = await api.request('/api/settings/retention');
        const data = await res.json();
        if (res.ok) this.retentionForm = { logsDays: data.logsDays, source: data.source };
      } catch (e) {
        console.error('Failed to load retention settings', e);
      }
    },

    async saveRetentionSettings(): Promise<void> {
      this.isSavingRetention = true;
      try {
        const res = await api.request('/api/settings/retention', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ logsDays: Number(this.retentionForm.logsDays) })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to save log retention');
        this.retentionForm = { logsDays: data.logsDays, source: data.source };
        this.notify('Log retention saved');
      } catch (e) {
        this.notify((e as Error).message, 'error');
      } finally { this.isSavingRetention = false; }
    },

    /** Pauses or resumes sync for maintenance (no confirmation: it is undone with one click), then reloads health for the banner. */
    async setMaintenancePaused(paused: boolean): Promise<void> {
      if (this.maintenanceBusy) return;
      this.maintenanceBusy = true;
      try {
        const res = await api.request('/api/settings/maintenance', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paused })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || (paused ? 'Failed to pause sync' : 'Failed to resume sync'));
        this.notify(paused ? 'Sync paused for maintenance' : 'Sync resumed');
        await this.fetchHealth();
        if (this.tab === 'inbox') void this.fetchInbox();
      } catch (e) {
        this.notify((e as Error).message, 'error');
      } finally { this.maintenanceBusy = false; }
    },

    applyBackupState(data: BackupStatus): void {
      this.backupState = { ...data, backups: data.backups || [] };
      this.backupForm = { enabled: data.config.enabled, intervalHours: data.config.intervalHours, keep: data.config.keep };
    },

    formatBackupSize(bytes: number): string {
      if (bytes < 1024) return bytes + ' B';
      if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
      if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
      return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
    },

    async fetchBackupSettings(): Promise<void> {
      try {
        const res = await api.request('/api/settings/backup');
        const data = await res.json();
        if (res.ok) this.applyBackupState(data);
      } catch (e) {
        console.error('Failed to load backup settings', e);
      }
    },

    async saveBackupSettings(): Promise<void> {
      this.isSavingBackup = true;
      try {
        const res = await api.request('/api/settings/backup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            enabled: !!this.backupForm.enabled,
            intervalHours: Number(this.backupForm.intervalHours),
            keep: Number(this.backupForm.keep)
          })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to save backup settings');
        this.applyBackupState(data);
        this.notify('Backup settings saved');
      } catch (e) {
        this.notify((e as Error).message, 'error');
      } finally { this.isSavingBackup = false; }
    },

    async createBackup(): Promise<void> {
      this.isCreatingBackup = true;
      try {
        const res = await api.request('/api/backups', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}'
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to create backup');
        this.notify('Backup created');
        await this.fetchBackupSettings();
      } catch (e) {
        this.notify((e as Error).message, 'error');
      } finally { this.isCreatingBackup = false; }
      if (this.tab === 'inbox') { void this.fetchInbox(); void this.fetchHealth(); }
    },

    async downloadBackup(name: string): Promise<void> {
      try {
        const res = await api.request('/api/backups/' + encodeURIComponent(name) + '/download');
        if (!res.ok) {
          let msg = 'Download failed';
          try { msg = (await res.json()).error || msg; } catch (_) { /* not JSON */ }
          throw new Error(msg);
        }
        const url = URL.createObjectURL(await res.blob());
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      } catch (e) {
        this.notify((e as Error).message, 'error');
      }
    },
  } satisfies ThisType<App>;
}
