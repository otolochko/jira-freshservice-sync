import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { ConnectionDependencies, ConnectionDependencyRule, PublicConnection } from '../dto.js';
import { plural } from './confirm.js';

/** The last answer about one connection's dependencies; `data` stays when a later refresh fails. */
export interface DependenciesState {
  data: ConnectionDependencies | null;
  loading: boolean;
  error: string;
  /** Set by every load, so a late answer of an earlier one is dropped. */
  seq: number;
}

const BLANK: Readonly<DependenciesState> = { data: null, loading: false, error: '', seq: 0 };

const jobsText = (jobs: ConnectionDependencyRule['jobs']) => jobs.pending + ' pending, ' + jobs.processing + ' processing, ' + jobs.failed + ' failed';

/**
 * The rules that use a connection and their work (JFSHD-178, GET /api/connections/:id/dependencies): on the connection
 * row behind "Used by" and in the connection dialog. Loaded only when opened; it changes nothing.
 */
export function connectionDependenciesPart(api: ApiClient) {
  return {
    /** By connection id, shared by the row and the dialog, so both show the latest answer. */
    dependencyStates: {} as Record<string, DependenciesState>,
    /** The rows whose details are open. */
    dependencyOpen: {} as Record<string, boolean>,
    connectionFormDependenciesOpen: false,
    dependencySeq: 0,

    /** A blank state when nothing was loaded, so the markup can always be evaluated. */
    dependenciesOf(id: string | null): Readonly<DependenciesState> { return (id && this.dependencyStates[id]) || BLANK; },

    toggleDependencies(id: string): void {
      if (this.dependencyOpen[id]) {
        delete this.dependencyOpen[id];
        return;
      }
      this.dependencyOpen[id] = true;
      void this.loadDependencies(id);
    },

    toggleFormDependencies(): void {
      this.connectionFormDependenciesOpen = !this.connectionFormDependenciesOpen;
      if (this.connectionFormDependenciesOpen && this.connectionForm.id) void this.loadDependencies(this.connectionForm.id);
    },

    async loadDependencies(id: string): Promise<void> {
      const seq = ++this.dependencySeq;
      const previous = this.dependenciesOf(id).data;
      this.dependencyStates[id] = { data: previous, loading: true, error: '', seq };
      const settle = (data: ConnectionDependencies | null, error: string) => {
        if (this.dependencyStates[id]?.seq !== seq) return;
        this.dependencyStates[id] = { data, loading: false, error, seq };
        if (data && !error) this.adoptDependencies(data);
      };
      try {
        const res = await api.request('/api/connections/' + encodeURIComponent(id) + '/dependencies');
        if (res.status === 401) return;
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !Array.isArray(data.rules)) throw new Error(data.error || 'The rules and their work could not be loaded');
        settle(data, '');
      } catch (e) {
        settle(previous, (e as Error).message);
      }
    },

    /** The row's "Used by" (and the delete question) and the rules' states follow a newer answer instead of contradicting it. */
    adoptDependencies(data: ConnectionDependencies): void {
      this.setConnectionUsedBy(data.connectionId, data.rules.map(({ id, name }) => ({ id, name })));
      for (const { id, links, jobs } of data.rules) {
        const summary = this.integrationSummary[id];
        if (summary) Object.assign(summary, { links, pendingJobs: jobs.pending, failedJobs: jobs.failed });
      }
    },

    setConnectionUsedBy(id: string, usedBy: PublicConnection['usedBy']): void {
      const row = this.connectionById(id);
      if (row) row.usedBy = usedBy;
    },

    /** Reloads what is on the screen after the connection list was read again; the rows of deleted connections close. */
    refreshDependencies(): void {
      for (const id of Object.keys(this.dependencyOpen)) if (!this.connectionById(id)) delete this.dependencyOpen[id];
      const form = this.connectionModalOpen && this.connectionFormDependenciesOpen ? this.connectionForm.id : null;
      const rows = this.tab === 'connections' ? Object.keys(this.dependencyOpen) : [];
      for (const id of new Set([...rows, ...(form ? [form] : [])])) void this.loadDependencies(id);
    },

    dependencyRules(id: string | null): ConnectionDependencyRule[] { return this.dependenciesOf(id).data?.rules || []; },

    /** `2 rules, 14 synced pairs; queue: 3 pending, 0 processing, 1 failed`; '' while nothing is known. */
    dependenciesSummary(id: string | null): string {
      const rules = this.dependenciesOf(id).data?.rules;
      if (!rules) return '';
      if (!rules.length) return 'No rule uses this connection';
      const sum = (value: (rule: ConnectionDependencyRule) => number) => rules.reduce((total, rule) => total + value(rule), 0);
      return plural(rules.length, 'rule') + ', ' + plural(sum(rule => rule.links), 'synced pair') + '; queue: '
        + jobsText({ pending: sum(rule => rule.jobs.pending), processing: sum(rule => rule.jobs.processing), failed: sum(rule => rule.jobs.failed) });
    },

    /** When the numbers were read, also while a refresh runs or after it failed. */
    dependenciesTimeText(id: string | null): string {
      const { data, loading } = this.dependenciesOf(id);
      return [data && 'As of ' + this.formatDate(data.generatedAt), loading && (data ? 'updating…' : 'Loading…')].filter(Boolean).join(', ');
    },

    /** The state of a rule in words; `ruleStateOf` as everywhere, unless the loaded rule is older than this answer. */
    dependencyRuleState(rule: ConnectionDependencyRule): string {
      if (rule.unreadable) return 'Configuration cannot be read';
      const loaded = this.integrations.find(item => item.id === rule.id && item.enabled === rule.enabled);
      return loaded ? this.ruleStateOf(loaded).label : (rule.enabled ? 'Enabled' : 'Disabled');
    },

    /** The Queue links of a rule, one per status. */
    dependencyJobs(rule: ConnectionDependencyRule): Array<{ status: string; text: string }> {
      return [
        { status: 'PENDING', text: rule.jobs.pending + ' pending' },
        { status: 'PROCESSING', text: rule.jobs.processing + ' processing' },
        { status: 'FAILED', text: rule.jobs.failed + ' failed' }
      ];
    },

    /** The pairs and jobs of a rule in one line (the dialog, which has no links: leaving it would drop the form). */
    dependencyWorkText(rule: ConnectionDependencyRule): string {
      return plural(rule.links, 'synced pair') + '; queue: ' + jobsText(rule.jobs);
    },

    dependencySiblings(id: string | null): NonNullable<ConnectionDependencies['sameSite']> { return this.dependenciesOf(id).data?.sameSite || []; },

    dependencySiteNote(id: string | null): string {
      const { data } = this.dependenciesOf(id);
      if (!data) return '';
      if (!data.sameSite) return 'Not known: the configuration of this connection cannot be read';
      return data.sameSite.length ? 'Their rules do not depend on this connection' : 'None';
    },

    dependencySiblingText(sibling: NonNullable<ConnectionDependencies['sameSite']>[number]): string {
      return (sibling.usedBy.length ? 'used by ' + sibling.usedBy.map(rule => rule.name).join(', ') : 'not used by any rule')
        + (sibling.siteUnknown ? '; its configuration cannot be read, so it counts as the same site' : '');
    },

    /** Opens Sync rules narrowed by the connection and the rule's name; a rule that cannot be read is listed there above the filtered ones. */
    openDependencyRule(connectionId: string, rule: ConnectionDependencyRule): void {
      this.clearRuleFilters();
      if (!rule.unreadable) {
        this.ruleConnectionFilter = connectionId;
        this.ruleSearch = rule.name;
      }
      this.tab = 'integrations';
    },
  } satisfies ThisType<App>;
}
