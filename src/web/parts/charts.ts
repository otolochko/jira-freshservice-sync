import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { ChartConfig, ChartDay } from '../lineChart.js';

/** The run-success KPI card. */
export interface RunSuccess {
  figure: string;
  line: string;
  failed: number;
  hint: string;
}

/** The Activity charts: range selection, GET /api/stats/daily and the run-success KPI. */
export function chartsPart(api: ApiClient) {
  return {
    activityMetric: 'chart-items',
    chartRanges: [7, 14, 30, 90],
    chartRange: (() => { try { const saved = Number(localStorage.getItem('syncHub.chartRange')); return [7, 14, 30, 90].includes(saved) ? saved : 14; } catch (_e) { return 14; } })(),
    chartDays: [] as ChartDay[],
    chartsLoading: true,
    chartsError: false,
    chartCards: [
      { id: 'chart-items', type: 'bar', title: 'Synced items', description: 'Items synchronized per day', series: [{ key: 'syncedItems', label: 'Synced items', color: 'neutral' }] },
      { id: 'chart-runs', title: 'Runs', description: 'Runs per day, all and failed', series: [{ key: 'runs', label: 'All runs', color: 'neutral' }, { key: 'failedRuns', label: 'Failed runs', color: 'critical' }] },
      { id: 'chart-direction', type: 'stacked', title: 'Direction', description: 'Runs per day by direction', series: [{ key: 'jiraToFresh', label: 'To Freshworks', color: 'blue' }, { key: 'freshToJira', label: 'To Jira', color: 'orange' }] }
    ] as ChartConfig[],

    /** The Activity charts shown: the selected metric and the direction chart. */
    get visibleChartCards(): ChartConfig[] {
      return this.chartCards.filter(c => c.id === this.activityMetric || c.id === 'chart-direction');
    },

    /** Share of runs with a known direction over the selected period. */
    get directionShare(): Record<string, string> {
      const toFresh = this.chartDays.reduce((sum, d) => sum + (Number(d.jiraToFresh) || 0), 0);
      const toJira = this.chartDays.reduce((sum, d) => sum + (Number(d.freshToJira) || 0), 0);
      if (!toFresh && !toJira) return {};
      const tenths = Math.round(1000 * toFresh / (toFresh + toJira));
      return { jiraToFresh: tenths / 10 + '%', freshToJira: (1000 - tenths) / 10 + '%' };
    },

    // Run success over the Activity period (chartDays); a run is one processed record.
    get runSuccess(): RunSuccess {
      const hint = 'A run is one processed record; it fails if a step of its latest attempt failed. On a large installation the count can be up to a minute old';
      const days = this.chartRange;
      if (!this.chartDays.length && this.chartsLoading) return { figure: '—', line: 'Loading...', failed: 0, hint };
      if (!this.chartDays.length && this.chartsError) return { figure: '—', line: 'Activity unavailable', failed: 0, hint };
      const runs = this.chartDays.reduce((sum, d) => sum + (Number(d.runs) || 0), 0);
      const failed = Math.min(runs, this.chartDays.reduce((sum, d) => sum + (Number(d.failedRuns) || 0), 0));
      if (runs === 0) return { figure: '—', line: `No runs in the last ${days} days`, failed: 0, hint };
      const pct = Math.floor(((runs - failed) / runs) * 1000) / 10;
      return {
        figure: pct + '%',
        line: failed > 0 ? `${failed.toLocaleString()} of ${runs.toLocaleString()} runs failed` : `${runs.toLocaleString()} runs, none failed`,
        failed,
        hint
      };
    },

    setChartRange(days: number): void {
      if (this.chartRange === days) return;
      this.chartRange = days;
      this.chartDays = [];
      try { localStorage.setItem('syncHub.chartRange', String(days)); } catch (_e) { /* storage unavailable */ }
      void this.fetchDailyStats();
    },

    async fetchDailyStats(options: { background?: boolean } = {}): Promise<void> {
      const background = Boolean(options?.background);
      const requested = this.chartRange;
      if (!background) this.chartsLoading = true;
      try {
        const res = await api.request('/api/stats/daily?days=' + requested);
        if (requested !== this.chartRange) return;
        if (res.status === 401) {
          this.chartsError = false;
          return;
        }
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        const keys = ['runs', 'failedRuns', 'syncedItems', 'jiraToFresh', 'freshToJira'];
        const nextDays = (data.days || []).map((day: Record<string, unknown>) => {
          const row: ChartDay = { date: String(day.date) };
          for (const key of keys) row[key] = Number(day[key]) || 0;
          return row;
        });
        if (JSON.stringify(nextDays) !== JSON.stringify(this.chartDays)) {
          this.chartDays = nextDays;
        }
        this.chartsError = false;
      } catch (e) {
        if (requested !== this.chartRange) return;
        this.chartsError = true;
        console.error('Failed to load daily stats', e);
      } finally {
        if (!background && requested === this.chartRange) this.chartsLoading = false;
      }
    },
  } satisfies ThisType<App>;
}
