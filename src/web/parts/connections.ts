import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { PublicConnection } from '../dto.js';

/** The connection dialog's form; secrets are never prefilled. */
export interface ConnectionForm {
  id: string | null;
  /** Editing a connection whose stored configuration cannot be read: the form replaces it whole, secret included. */
  unreadable: boolean;
  type: 'jira' | 'fresh';
  name: string;
  baseUrl: string;
  email: string;
  apiToken: string;
  serviceAccountId: string;
  apiGateway: boolean;
  platform: string;
  domain: string;
  apiKey: string;
  serviceAgentId: string;
  /** The IANA time zone of dates; '' is UTC. */
  dateTimezone: string;
}

/** Whether two `usedBy` lists name the same rules (both come in the order of the rule list). */
const sameRules = (a: PublicConnection['usedBy'], b: PublicConnection['usedBy']) => a.map(r => r.id).join() === b.map(r => r.id).join();

/** The Connections tab: named Jira and Freshworks connections, the connection dialog, tests and deletion. */
export function connectionsPart(api: ApiClient) {
  return {
    connections: [] as PublicConnection[],
    connectionsLoaded: false,
    connectionsError: false,
    connectionNotices: {} as Record<string, { kind: string; text: string }>,
    connectionBusyId: null as string | null,
    connectionModalOpen: false,
    connectionSaving: false,
    connectionFormError: '',
    connectionFieldErrors: {} as Record<string, string>,
    connectionFieldKeys: ['name', 'baseUrl', 'email', 'apiToken', 'serviceAccountId', 'platform', 'domain', 'apiKey', 'serviceAgentId', 'dateTimezone'],
    connectionForm: { id: null, unreadable: false, type: 'jira', name: '', baseUrl: '', email: '', apiToken: '', serviceAccountId: '', apiGateway: false, platform: 'freshservice', domain: '', apiKey: '', serviceAgentId: '', dateTimezone: '' } as ConnectionForm,
    connectionSections: [
      { type: 'jira', title: 'Atlassian Jira', icon: 'fa-brands fa-jira', description: 'Jira Cloud / Data Center sites', addLabel: 'Add Jira connection', emptyText: 'No Jira connection yet' },
      { type: 'fresh', title: 'Freshworks', icon: 'icon-ticket', description: 'Freshservice and Freshdesk accounts', addLabel: 'Add Freshworks connection', emptyText: 'No Freshworks connection yet' }
    ],

    get jiraConnections(): PublicConnection[] { return this.connections.filter(c => c.type === 'jira'); },
    get freshConnections(): PublicConnection[] { return this.connections.filter(c => c.type === 'fresh'); },
    get hasRequiredConnections(): boolean { return this.jiraConnections.length > 0 && this.freshConnections.length > 0; },

    connectionsOf(type: string): PublicConnection[] { return this.connections.filter(c => c.type === type); },
    connectionById(id: string | null | undefined): PublicConnection | null { return id ? this.connections.find(c => c.id === id) || null : null; },
    connectionName(id: string | null | undefined): string { return this.connectionById(id)?.name || 'Unknown connection'; },
    connectionLabel(c: PublicConnection): string {
      if (c.unreadable) return c.name + ' (cannot be read)';
      const host = (c.type === 'jira' ? c.config?.baseUrl : c.config?.domain) || '';
      return host ? c.name + ' (' + host.replace(/^https?:\/\//i, '').replace(/\/+$/, '') + ')' : c.name;
    },
    /** The public configuration of a connection row; empty for a connection that cannot be read (it has none). */
    connectionConfig(c: PublicConnection): NonNullable<PublicConnection['config']> { return c.config || {}; },
    /** The names of the rules that use a connection, comma separated. */
    connectionUsedByNames(c: PublicConnection): string { return c.usedBy.map(u => u.name).join(', '); },
    /** The result of the last test or failed delete of a connection row; an empty notice when there is none. */
    connectionNotice(id: string): { kind: string; text: string } { return this.connectionNotices[id] || { kind: '', text: '' }; },

    async fetchConnections(): Promise<void> {
      let authRejected = false;
      try {
        const res = await api.request('/api/connections');
        if (res.status === 401) {
          authRejected = true;
          this.connectionsError = false;
          return;
        }
        const data = await res.json();
        if (!res.ok || !Array.isArray(data.connections)) throw new Error(data.error || 'Failed to load connections');
        this.connections = data.connections;
        this.connectionsError = false;
        // The Sync rules Connection filter lists only these connections: one that is gone has no option to show.
        if (this.ruleConnectionFilter && !this.connectionById(this.ruleConnectionFilter)) this.ruleConnectionFilter = '';
        this.refreshDependencies();
      } catch (e) {
        this.connectionsError = true;
        console.error('Failed to load connections', e);
      } finally {
        if (!authRejected) this.connectionsLoaded = true;
      }
    },

    openConnectionModal(type: 'jira' | 'fresh', connection: PublicConnection | null = null): void {
      const cfg: NonNullable<PublicConnection['config']> = connection?.config || {};
      this.connectionFormError = '';
      this.connectionFieldErrors = {};
      this.connectionFormDependenciesOpen = false;
      // Secrets are never prefilled; a blank secret keeps the stored one on edit (none can be kept when it cannot be read).
      this.connectionForm = {
        id: connection?.id || null,
        unreadable: Boolean(connection?.unreadable),
        type,
        name: connection?.name || '',
        baseUrl: cfg.baseUrl || '',
        email: cfg.email || '',
        apiToken: '',
        serviceAccountId: cfg.serviceAccountId || '',
        apiGateway: Boolean(cfg.cloudId),
        platform: cfg.platform || 'freshservice',
        domain: cfg.domain || '',
        apiKey: '',
        serviceAgentId: cfg.serviceAgentId ? String(cfg.serviceAgentId) : '',
        dateTimezone: cfg.dateTimezone || ''
      };
      this.connectionModalOpen = true;
    },

    async saveConnection(): Promise<void> {
      const form = this.connectionForm;
      const config: Record<string, unknown> = form.type === 'jira'
        ? { baseUrl: form.baseUrl.trim(), email: form.email.trim(), serviceAccountId: form.serviceAccountId.trim(), apiGateway: form.apiGateway }
        : { platform: form.platform, domain: form.domain.trim(), serviceAgentId: form.serviceAgentId.trim(), dateTimezone: form.dateTimezone.trim() };
      const secret = form.type === 'jira' ? form.apiToken.trim() : form.apiKey.trim();
      if (secret) config[form.type === 'jira' ? 'apiToken' : 'apiKey'] = secret;
      this.connectionSaving = true;
      this.connectionFormError = '';
      this.connectionFieldErrors = {};
      try {
        const send = async (confirmSiteChange: boolean) => {
          const res = await api.request(form.id ? '/api/connections/' + encodeURIComponent(form.id) : '/api/connections', {
            method: form.id ? 'PUT' : 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(form.id ? { name: form.name.trim(), config, ...(confirmSiteChange ? { confirmSiteChange: true } : {}) } : { type: form.type, name: form.name.trim(), config })
          });
          return { res, data: await res.json().catch(() => ({})) };
        };
        let { res, data } = await send(false);
        // The site of a connection with synchronized records changes only after an explicit confirmation; so does the
        // replacement of one that cannot be read, whose old site cannot be compared with the new one.
        if (res.status === 409 && data.requiresConfirmation) {
          // The answer names the rules that use the connection now; the loaded list can be older.
          const usedBy = data.usedBy as PublicConnection['usedBy'];
          const known = this.connectionById(form.id)?.usedBy;
          const changed = known !== undefined && !sameRules(known, usedBy);
          if (form.id && changed) {
            this.setConnectionUsedBy(form.id, usedBy);
            this.refreshDependencies();
          }
          if (!await this.askConfirm({
            title: form.unreadable ? 'Replace connection configuration' : 'Change connection site',
            message: data.error + (form.unreadable ? '\n\nReplace the configuration anyway?' : '\n\nChange the site anyway?'),
            details: [
              ...(usedBy.length ? ['Rules using this connection: ' + usedBy.map(r => r.name).join(', ')] : []),
              ...(changed ? ['These rules changed after this page was loaded'] : []),
              'Synced pairs of this connection then resolve the same ' + (form.type === 'jira' ? 'Jira issue keys' : 'Freshworks ticket IDs') +
                (form.unreadable ? ' on the site entered here' : ' on the new site')
            ],
            confirmLabel: form.unreadable ? 'Replace configuration' : 'Change site',
            tone: 'danger'
          })) throw new Error(data.error);
          ({ res, data } = await send(true));
        }
        if (!res.ok) {
          // `details.fields` is keyed by full path (`config.baseUrl`): show each message under its input and
          // keep only what has no input (or an older response shape) in the summary.
          const shown: Record<string, string> = {};
          const rest: string[] = [];
          if (data.details?.fields) {
            for (const [path, messages] of Object.entries(data.details.fields)) {
              const key = path.replace(/^config\./, '');
              const message = ([] as string[]).concat(messages as string | string[]).join(' ');
              if (this.connectionFieldKeys.includes(key)) shown[key] = message;
              else rest.push((path === '_form' ? '' : path + ': ') + message);
            }
          } else {
            rest.push(...Object.entries(data.details?.fieldErrors || {}).map(([key, messages]) => key + ': ' + ([] as string[]).concat(messages as string | string[]).join(', ')));
          }
          if (this.connectionForm === form) this.connectionFieldErrors = shown;
          throw new Error((data.error || 'Failed to save connection') + (rest.length ? ' (' + rest.join('; ') + ')' : ''));
        }
        if (this.connectionForm === form) this.connectionModalOpen = false;
        this.notify(form.unreadable ? 'Connection configuration replaced' : form.id ? 'Connection updated' : 'Connection verified and saved successfully!');
        await this.fetchConnections();
      } catch (e) {
        // A newer modal may have replaced the form while this request ran: leave it untouched.
        if (this.connectionForm === form) this.connectionFormError = (e as Error).message;
      } finally {
        form.apiToken = '';
        form.apiKey = '';
        this.connectionSaving = false;
      }
    },

    async testConnectionById(c: PublicConnection): Promise<void> {
      this.connectionBusyId = c.id;
      delete this.connectionNotices[c.id];
      try {
        const res = await api.request('/api/connections/' + encodeURIComponent(c.id) + '/test', { method: 'POST' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Connection test failed');
        const who = data.user?.displayName || data.user?.emailAddress || data.agent?.email || data.agent?.contact?.email || data.agent?.contact?.name || '';
        this.connectionNotices[c.id] = { kind: 'ok', text: 'Connection works' + (who ? ' (authenticated as ' + who + ')' : '') + '.' };
      } catch (e) {
        this.connectionNotices[c.id] = { kind: 'error', text: (e as Error).message };
      } finally {
        this.connectionBusyId = null;
      }
    },

    async deleteConnection(c: PublicConnection): Promise<void> {
      const rules = (c.usedBy || []).map(r => r.name);
      if (!await this.askConfirm({
        title: 'Delete connection',
        message: 'Delete the connection "' + c.name + '"?',
        details: rules.length
          ? ['Used by: ' + rules.join(', '), 'The server refuses to delete it until these rules use another connection']
          : ['No integration rule uses it', 'Deleted: its stored credentials and any maintenance windows planned for it'],
        confirmLabel: 'Delete connection',
        tone: 'danger'
      })) return;
      this.connectionBusyId = c.id;
      delete this.connectionNotices[c.id];
      try {
        const res = await api.request('/api/connections/' + encodeURIComponent(c.id), { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        if (res.status === 409 && data.usedBy) {
          // The refusal names the rules that use the connection now: show them with their work, in place of an older list.
          const changed = !sameRules(c.usedBy || [], data.usedBy);
          this.setConnectionUsedBy(c.id, data.usedBy);
          this.dependencyOpen[c.id] = true;
          void this.loadDependencies(c.id);
          throw new Error(data.error + (changed ? '. These rules changed after this page was loaded; the list is updated' : ''));
        }
        if (!res.ok) throw new Error(data.error || 'Failed to delete connection');
        this.notify('Connection removed');
        await this.fetchConnections();
      } catch (e) {
        this.connectionNotices[c.id] = { kind: 'error', text: (e as Error).message };
      } finally {
        this.connectionBusyId = null;
      }
    },
  } satisfies ThisType<App>;
}
