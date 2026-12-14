import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { DashboardStats } from '../dto.js';

/** The dashboard KPI counters (GET /api/stats). */
export function statsPart(api: ApiClient) {
  return {
    // Bento stats
    stats: {
      syncLinksCount: 0,
      syncedTasksCount: 0,
      queuePendingCount: 0,
      queueFailedCount: 0,
      successLogsCount: 0,
      errorLogsCount: 0,
      activeIntegrationsCount: 0
    } as DashboardStats,

    /** The Synced issues figure: the linked pair count with thousands separators, or '—' while unknown. */
    get syncLinksFigure(): string {
      return this.stats.syncLinksCount?.toLocaleString() ?? '—';
    },

    async fetchStats(): Promise<void> {
      try {
        const res = await api.request('/api/stats');
        if (res.ok) {
          const data = await res.json();
          this.stats = data;
        }
        // A 401 is the server's own answer (the session expired and the API client is already going to the login
        // page), so the engine counts as reachable: the status must not flash Engine unreachable before the redirect.
        this.engineOnline = res.ok || res.status === 401;
      } catch (e) {
        this.engineOnline = false;
        console.error('Failed to load stats', e);
      }
    },
  } satisfies ThisType<App>;
}
