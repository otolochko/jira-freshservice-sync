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

    async fetchStats(): Promise<void> {
      try {
        const res = await api.request('/api/stats');
        if (res.ok) {
          const data = await res.json();
          this.stats = data;
        }
        this.engineOnline = res.ok || res.status === 401;
        if (res.ok) await this.fetchFailedJobs();
      } catch (e) {
        this.engineOnline = false;
        console.error('Failed to load stats', e);
      }
    },
  } satisfies ThisType<App>;
}
