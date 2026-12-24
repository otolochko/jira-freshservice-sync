import type { App } from '../app.js';
import type { InboxGroup, IntegrationRule } from '../dto.js';
import { isWithinSchedule } from '../../services/sync/scheduleHelper.js';
import { plural } from './confirm.js';

const attentionLabels: Record<InboxGroup, string> = {
  system: 'service issue', rules: 'blocked rule', metadata: 'outdated rule', polling: 'polling issue',
  intents: 'uncertain creation', links: 'affected pair', jobs: 'failed job'
};

interface OverviewRule {
  id: string;
  name: string;
  direction: string;
  status: string;
  priority: number;
  last: string;
  lastTitle: string;
}

// Keep problems above normal waits and healthy rules. A completed poll in one direction
// does not prove that the other direction of a bidirectional rule is working.
function ruleStatus(app: App, rule: IntegrationRule): [string, number] {
  if (!rule.enabled) return ['Disabled', 4];
  const ids = [rule.jiraConnectionId, rule.freshConnectionId];
  // A connection that is not in the list counts only once the list is held (the gate of the map), so a rule does not
  // flash 'Check connections' before the first load; the map marks the same connection 'Not found'.
  const listHeld = app.connectionsLoaded && (!app.connectionsError || app.connections.length > 0);
  const broken = (id: string | null | undefined, type: 'jira' | 'fresh'): boolean => {
    if (!id) return true;
    const connection = app.connectionById(id);
    return connection ? !!connection.unreadable || connection.type !== type : listHeld;
  };
  if (broken(rule.jiraConnectionId, 'jira') || broken(rule.freshConnectionId, 'fresh')) return ['Check connections', 0];
  if (app.integrationSummary[rule.id]?.failedJobs) return ['Failed jobs', 0];
  const health = app.health;
  if (!health || !app.engineOnline || health.status === 'error') return ['Unknown', 2];
  if (app.maintenancePaused) return ['Maintenance', 2];
  const now = new Date(health.checkedAt || Date.now());
  if (!isWithinSchedule(rule, now).allowed) return ['Outside schedule', 2];
  const directions = rule.direction === 'BIDIRECTIONAL' ? ['JIRA_TO_FRESH', 'FRESH_TO_JIRA'] : [rule.direction];
  const polls = directions.map(direction => health.polling.find(p => p.integrationId === rule.id && p.direction === direction));
  if (polls.some(p => p?.lastError)) return ['Poll failed', 0];
  if (polls.some(p => p?.stale)) return ['Poll overdue', 1];
  if (health.rateLimits?.some(r => ids.includes(r.connectionId) && Date.parse(r.pausedUntil) > now.getTime())) return ['Rate limited', 1];
  if (polls.some(p => p?.coverage === 'CATCHING_UP')) return ['Catching up', 2];
  if (polls.some(p => !p?.lastCompletedAt)) return ['Awaiting poll', 2];
  return ['Healthy', 3];
}

export function overviewPart() {
  return {
    /**
     * The state of one rule in words with its priority (0 failing, 1 overdue or limited, 2 waiting, paused or catching up, 3 healthy,
     * 4 disabled): the single source of the state text of the Overview table, the rule list rows and the topology map.
     */
    ruleStateOf(rule: IntegrationRule): { label: string; priority: number } {
      const [label, priority] = ruleStatus(this, rule);
      return { label, priority };
    },

    /** Whether the Overview Sync rules table is expanded (`localStorage` `syncHub.overviewRulesOpen`); collapsed unless the stored value is `1`. */
    overviewRulesOpen: (() => { try { return localStorage.getItem('syncHub.overviewRulesOpen') === '1'; } catch (_e) { return false; } })(),

    toggleOverviewRules(): void {
      this.overviewRulesOpen = !this.overviewRulesOpen;
      try { localStorage.setItem('syncHub.overviewRulesOpen', this.overviewRulesOpen ? '1' : '0'); } catch (_e) { /* storage unavailable */ }
    },

    /** Match the chart's inclusive UTC days, even if the viewer displays timestamps in local time. */
    openActivityLogs(failedOnly = false): void {
      this.clearLogFilters();
      this.logFrom = this.chartDays[0]?.date ?? '';
      this.logTo = this.chartDays.at(-1)?.date ?? '';
      if (failedOnly) this.logFilter = 'FAILED';
      this.tab = 'logs';
    },

    /** View all logs: clears the Activity logs filters, then opens that tab. */
    viewAllLogs(): void {
      this.clearLogFilters();
      this.tab = 'logs';
    },

    get enabledRules(): number {
      return this.integrations.filter(rule => rule.enabled).length;
    },

    get attentionGroups(): string[] {
      const counts = this.health?.inbox?.counts;
      if (!counts) return [];
      return (Object.keys(attentionLabels) as InboxGroup[])
        .filter(group => counts[group] > 0).map(group => plural(counts[group], attentionLabels[group]));
    },

    get overviewRules(): OverviewRule[] {
      const rows: OverviewRule[] = this.invalidIntegrations.map(({ id, name }) => ({
        id, name, direction: '—', status: 'Invalid configuration', priority: 0, last: '—', lastTitle: ''
      }));
      for (const rule of this.integrations) {
        const { label: status, priority } = this.ruleStateOf(rule);
        const { last, lastTitle } = this.rulePolling(rule);
        rows.push({ id: rule.id, name: rule.name, direction: this.directionLabel(rule.direction), status, priority, last, lastTitle });
      }
      return rows.sort((a, b) => a.priority - b.priority).slice(0, 6);
    }
  } satisfies ThisType<App>;
}
