import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { IntegrationRule } from '../dto.js';

/** What the import dialog shows about the pasted JSON before importing it. */
export interface ImportPreview {
  kind?: 'hub';
  rulesCount: number;
  names?: string[];
  projectKey?: string;
  projectName?: string;
  rightApp?: string;
  types?: Array<{ jiraType: string; freshType: string; statusesCount: number; fieldsCount: number }>;
}

/** The parts of an external configuration's issue type mapping the preview reads. */
interface ExternalTypeMapping {
  left?: { name?: string; id?: string };
  right?: { name?: string; id?: string };
  statusTransitionConfiguration?: { groups?: unknown[] };
  propertiesConfiguration?: { properties?: unknown[] };
}

/** `format` of a Sync Hub integrations export (GET /api/integrations/export). */
const HUB_EXPORT_FORMAT = 'jira-fresh-sync-hub/integrations';

/** Import of Sync Hub exports and external configurations, and the JSON export of rules. */
export function importExportPart(api: ApiClient) {
  return {
    importModalOpen: false,
    importRawJson: '',
    importParsedPreview: null as ImportPreview | null,
    importingRules: false,
    importParseError: '',

    openImportModal(): void {
      this.importModalOpen = true;
      this.importRawJson = '';
      this.importParsedPreview = null;
      this.importParseError = '';
    },

    handleImportFileUpload(event: Event): void {
      const file = (event.target as HTMLInputElement).files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = (e) => {
        this.importRawJson = e.target!.result as string;
        this.parseImportJson();
      };
      reader.readAsText(file);
    },

    parseImportJson(): void {
      this.importParseError = '';
      this.importParsedPreview = null;
      if (!this.importRawJson.trim()) return;

      try {
        const data = JSON.parse(this.importRawJson);
        if (data && data.format === HUB_EXPORT_FORMAT) {
          const rules = Array.isArray(data.integrations) ? data.integrations : [];
          if (rules.length === 0) {
            this.importParseError = 'No integration rules found in this Sync Hub export.';
            return;
          }
          this.importParsedPreview = {
            kind: 'hub',
            rulesCount: rules.length,
            names: rules.map((r: { name?: string; jiraProjectKey?: string } | null) => (r && (r.name || r.jiraProjectKey)) || 'Unnamed rule')
          };
          return;
        }
        const projectKey = data.triggers?.left?.configuration?.project?.key || 'Unknown';
        const projectName = data.triggers?.left?.configuration?.project?.name || projectKey;
        const rightApp = data.triggers?.right?.app || 'Freshservice';
        const types = (data.types || []).map((t: ExternalTypeMapping) => ({
          jiraType: t.left?.name || t.left?.id || 'Unknown',
          freshType: t.right?.name || t.right?.id || 'Unknown',
          statusesCount: t.statusTransitionConfiguration?.groups?.length || 0,
          fieldsCount: t.propertiesConfiguration?.properties?.length || 0
        }));

        if (types.length === 0) {
          this.importParseError = 'No issue type mappings ("types") found in this configuration JSON.';
          return;
        }

        this.importParsedPreview = {
          projectKey,
          projectName,
          rightApp,
          rulesCount: types.length,
          types
        };
      } catch (e) {
        this.importParseError = 'Invalid JSON: ' + (e as Error).message;
      }
    },

    async exportIntegrations(item?: IntegrationRule | null): Promise<void> {
      try {
        const res = await api.request(item ? '/api/integrations/' + encodeURIComponent(item.id) + '/export' : '/api/integrations/export');
        if (!res.ok) {
          let msg = 'Export failed';
          try { msg = (await res.json()).error || msg; } catch (_) { /* not JSON */ }
          throw new Error(msg);
        }
        const disposition = res.headers.get('Content-Disposition') || '';
        const match = /filename\*=UTF-8''([^;]+)|filename="?([^";]+)"?/i.exec(disposition);
        let filename = 'sync-hub-integrations.json';
        if (match) {
          try { filename = decodeURIComponent(match[1] || match[2]); } catch (_) { filename = match[2] || filename; }
        }
        const blob = new Blob([await res.text()], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        this.notify('Exported ' + filename);
      } catch (e) {
        this.notify((e as Error).message, 'error');
      }
    },

    async importExternalConfig(): Promise<void> {
      if (!this.importRawJson.trim()) return;
      this.importingRules = true;
      try {
        const payload = JSON.parse(this.importRawJson);
        const isHub = payload && payload.format === HUB_EXPORT_FORMAT;
        const res = await api.request(isHub ? '/api/integrations/import' : '/api/integrations/import/external', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Import failed');
        this.notify(`Imported ${data.count} integration rules (disabled). Review and enable them to start syncing.`);
        if (data.warnings?.length) this.notify(data.warnings.join(' '), 'info', 20000);
        this.importModalOpen = false;
        await this.fetchIntegrations();
        await this.fetchStats();
      } catch (e) {
        this.notify((e as Error).message, 'error');
      } finally {
        this.importingRules = false;
      }
    },
  } satisfies ThisType<App>;
}
