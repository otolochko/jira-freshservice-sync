import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { ConnectionDiagnostics, DiagnosticCheck, DiagnosticStatus, PublicConnection } from '../dto.js';
import { plural } from './confirm.js';

/** Each status in words, the class of its dot and its part of the summary; the summary lists them in this order. */
const STATUSES: Record<DiagnosticStatus, { label: string; tone: string; count: (n: number) => string }> = {
  CONFIRMED: { label: 'Confirmed', tone: 'status-success', count: n => n + ' confirmed' },
  DENIED: { label: 'Access denied', tone: 'status-failed', count: n => n + ' access denied' },
  UNSUPPORTED: { label: 'Not supported', tone: 'status-skipped', count: n => n + ' not supported' },
  TEMPORARY: { label: 'Temporary error', tone: 'status-failed', count: n => plural(n, 'temporary error') },
  UNEXPECTED: { label: 'Unexpected answer', tone: 'status-failed', count: n => plural(n, 'unexpected answer') },
  UNCONFIRMED: { label: 'Not confirmed', tone: 'status-skipped', count: n => n + ' not confirmed' },
  NOT_RUN: { label: 'Not checked', tone: 'status-skipped', count: n => n + ' not checked' },
};

const GROUPS = [
  { kind: 'read', title: 'Reads', note: '' },
  { kind: 'write', title: 'Write rights', note: 'Nothing was written to test these' },
] as const;

/** The open "Check access" panel of one connection. */
export interface DiagnosticsPanel {
  /** `''` connection only, `rule:<id>`, or `project`; null until the operator chooses, which means the default. */
  scope: string | null;
  projectKey: string;
  result: ConnectionDiagnostics | null;
  error: string;
  /** What the result or error belongs to: the scope asked for and, for an error, the `updatedAt` of the row. */
  askedScope: string;
  errorAt: string | undefined;
  /** Set by every open, run and change of the scope, so a late answer of an earlier run is dropped. */
  seq: number;
}

/** The project keys the route takes. */
const PROJECT_KEY = /^[A-Za-z][A-Za-z0-9_]*$/;

const BLANK: Readonly<DiagnosticsPanel> = { scope: null, projectKey: '', result: null, error: '', askedScope: '', errorAt: undefined, seq: 0 };

/**
 * "Check access" on a connection row (JFSHD-187): read-only checks of what the connection can do
 * (POST /api/connections/:id/diagnostics). Nothing is sent until Run checks, and nothing is stored in the browser.
 */
export function connectionDiagnosticsPart(api: ApiClient) {
  return {
    /** By connection id; a connection has an entry only while its panel is open, so closing it drops everything. */
    diagnosticPanels: {} as Record<string, DiagnosticsPanel>,
    diagnosticSeq: 0,
    /**
     * Connections whose run has not been answered yet. Kept apart from the panel: the server goes on with a run whose
     * panel was closed or changed, and refuses a second one meanwhile.
     */
    diagnosticRuns: {} as Record<string, boolean>,

    diagnosticsRunning(id: string): boolean { return Boolean(this.diagnosticRuns[id]); },
    diagnosticsIsOpen(id: string): boolean { return Boolean(this.diagnosticPanels[id]); },
    /** The panel of a connection; a blank one when it is closed, so the markup can be evaluated while it goes away. */
    diagnosticsPanel(id: string): Readonly<DiagnosticsPanel> { return this.diagnosticPanels[id] || BLANK; },

    toggleDiagnostics(c: PublicConnection): void {
      if (this.diagnosticPanels[c.id]) delete this.diagnosticPanels[c.id];
      else this.diagnosticPanels[c.id] = { ...BLANK, seq: ++this.diagnosticSeq };
    },

    /** The chosen scope while the connection still offers it, else its first rule, else the connection only. */
    diagnosticsScope(c: PublicConnection): string {
      const { scope } = this.diagnosticsPanel(c.id);
      if (scope === '' || (scope === 'project' && c.type === 'jira') || c.usedBy.some(rule => 'rule:' + rule.id === scope)) return scope as string;
      return c.usedBy.length ? 'rule:' + c.usedBy[0].id : '';
    },

    /** Drops the result and the error, and the answer of a run in flight when it comes: they belong to what was asked before. */
    resetDiagnostics(panel: DiagnosticsPanel): void {
      panel.seq = ++this.diagnosticSeq;
      panel.result = null;
      panel.error = '';
    },

    setDiagnosticsScope(c: PublicConnection, scope: string): void {
      const panel = this.diagnosticPanels[c.id];
      if (!panel) return;
      panel.scope = scope;
      this.resetDiagnostics(panel);
    },

    setDiagnosticsProject(c: PublicConnection, projectKey: string): void {
      const panel = this.diagnosticPanels[c.id];
      if (!panel) return;
      panel.projectKey = projectKey;
      this.resetDiagnostics(panel);
    },

    diagnosticsRunBlocked(c: PublicConnection): boolean {
      const panel = this.diagnosticsPanel(c.id);
      return this.diagnosticsRunning(c.id) || (this.diagnosticsScope(c) === 'project' && !panel.projectKey.trim());
    },

    async runDiagnostics(c: PublicConnection): Promise<void> {
      const panel = this.diagnosticPanels[c.id];
      if (!panel || this.diagnosticsRunBlocked(c)) return;
      const scope = this.diagnosticsScope(c);
      const projectKey = panel.projectKey.trim().toUpperCase();
      const body = scope === 'project' ? { projectKey }
        : scope ? { integrationId: scope.slice('rule:'.length) } : {};
      this.resetDiagnostics(panel);
      panel.askedScope = scope;
      const fail = (message: string) => {
        panel.error = message;
        panel.errorAt = this.connectionById(c.id)?.updatedAt;
      };
      if (scope === 'project' && !PROJECT_KEY.test(projectKey)) {
        fail('Enter a project key, for example PROJ');
        return;
      }
      const seq = panel.seq;
      // A closed panel and another scope both leave this run's answer without a place to go.
      const current = () => this.diagnosticPanels[c.id]?.seq === seq;
      this.diagnosticRuns[c.id] = true;
      try {
        const res = await api.request('/api/connections/' + encodeURIComponent(c.id) + '/diagnostics', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        if (res.status === 401) return;
        const data = await res.json().catch(() => ({}));
        if (!current()) return;
        if (!res.ok || !Array.isArray(data.checks)) throw new Error(data.error || 'Access check failed');
        // The row can be older than the connection the checks used (changed in another tab): read it once more.
        if (data.connectionUpdatedAt !== this.connectionById(c.id)?.updatedAt) {
          await this.fetchConnections();
          if (!current()) return;
          if (data.connectionUpdatedAt !== this.connectionById(c.id)?.updatedAt) {
            throw new Error('The connection changed while the checks ran; run them again');
          }
        }
        panel.result = data;
      } catch (e) {
        if (current()) fail((e as Error).message);
      } finally {
        delete this.diagnosticRuns[c.id];
      }
    },

    /** The result of the panel, only while the connection is still the configuration the checks used and offers their scope. */
    diagnosticsResult(c: PublicConnection): ConnectionDiagnostics | null {
      const { result, askedScope } = this.diagnosticsPanel(c.id);
      return result && result.connectionUpdatedAt === c.updatedAt && askedScope === this.diagnosticsScope(c) ? result : null;
    },

    /** Why the last run failed, under the same conditions as a result; '' otherwise. */
    diagnosticsError(c: PublicConnection): string {
      const { error, errorAt, askedScope } = this.diagnosticsPanel(c.id);
      return errorAt === c.updatedAt && askedScope === this.diagnosticsScope(c) ? error : '';
    },

    /** `8 confirmed, 1 access denied, 2 not confirmed`; '' without a result. */
    diagnosticsSummary(c: PublicConnection): string {
      const checks = this.diagnosticsResult(c)?.checks || [];
      return Object.entries(STATUSES).flatMap(([status, { count }]) => {
        const n = checks.filter(check => check.status === status).length;
        return n ? [count(n)] : [];
      }).join(', ');
    },

    /** What the result was checked for, as the server answered it, and when. */
    diagnosticsRunText(c: PublicConnection): string {
      const result = this.diagnosticsResult(c);
      if (!result) return '';
      const { integrationId, integrationName, projectKey, issueType, workspaceId } = result.context;
      const details = [projectKey && 'project ' + projectKey, issueType && 'issue type ' + issueType, workspaceId !== null && 'workspace ' + workspaceId]
        .filter(Boolean).join(', ');
      const scope = integrationId ? 'Rule ' + (integrationName || 'Unnamed integration') + (details ? ' (' + details + ')' : '')
        : details ? details.charAt(0).toUpperCase() + details.slice(1) : 'Connection only';
      return scope + ' · ' + this.formatDate(result.finishedAt);
    },

    diagnosticsPausedText(c: PublicConnection): string {
      const until = this.diagnosticsResult(c)?.pausedUntil;
      return until ? 'The site is rate limited until ' + this.formatDate(until) + '; the remaining checks did not run' : '';
    },

    /** The checks of the result as Reads and Write rights, in the order they ran; an empty group is left out. */
    diagnosticsGroups(c: PublicConnection): Array<{ kind: string; title: string; note: string; checks: DiagnosticCheck[] }> {
      const checks = this.diagnosticsResult(c)?.checks || [];
      return GROUPS.map(group => ({ ...group, checks: checks.filter(check => check.kind === group.kind) })).filter(group => group.checks.length);
    },

    diagnosticsStatusLabel(status: DiagnosticStatus): string { return STATUSES[status]?.label ?? status; },
    diagnosticsStatusClass(status: DiagnosticStatus): string { return STATUSES[status]?.tone ?? 'status-skipped'; },

    /** `320 ms` or `1.4 s`; '' for a step that sent no request. */
    diagnosticsDuration(ms: number | null): string {
      if (ms === null) return '';
      return ms < 1000 ? Math.round(ms) + ' ms' : (ms / 1000).toFixed(1) + ' s';
    },

    /** How long a step took and when it ended. */
    diagnosticsMeta(check: DiagnosticCheck): string {
      return [this.diagnosticsDuration(check.durationMs), this.formatDate(check.checkedAt)].filter(Boolean).join(' · ');
    },

    diagnosticsProvider(c: PublicConnection): string {
      if (c.type === 'jira') return 'Jira';
      return this.connectionConfig(c).platform === 'freshdesk' ? 'Freshdesk' : 'Freshservice';
    },
  } satisfies ThisType<App>;
}
