import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { QueueHourlyStats, QueueJob } from '../dto.js';
import type { ChartConfig, ChartDay } from '../lineChart.js';
import { plural } from './confirm.js';

/** The Queue page and the failed-jobs card: throughput chart, job lists by status, job actions, retry and dismiss. */
export function queuePart(api: ApiClient) {
  return {
    queuePageSize: 50,
    queueStatuses: [
      { id: 'PENDING', label: 'Pending' },
      { id: 'PROCESSING', label: 'Processing' },
      { id: 'COMPLETED', label: 'Completed' },
      { id: 'FAILED', label: 'Failed' }
    ],
    queueStatus: 'PENDING',
    queueJobs: [] as QueueJob[],
    queueTotal: 0,
    queueCounts: {} as Record<string, number>,
    queueOffset: 0,
    queueLoading: false,
    queueError: false,
    queueSeq: 0,
    queueInFlight: false,
    queueTimer: null as number | null,
    
    failedJobs: [] as QueueJob[],
    failedJobsBusy: false,

    queueChart: {
      id: 'chart-queue', unit: 'hour', title: 'Throughput', description: 'Jobs finished per hour, last 24 hours',
      series: [{ key: 'completed', label: 'Completed', color: 'neutral' }, { key: 'failed', label: 'Failed', color: 'critical' }]
    } as ChartConfig,
    queueHours: [] as ChartDay[],
    queueHoursLoading: true,
    queueHoursError: false,

    // Queue page: loaded on entering the page and refreshed every 10 s while it is shown and Auto-refresh is on.
    get queueRangeLabel(): string {
      if (!this.queueTotal) return '';
      const from = this.queueOffset + 1;
      const to = Math.min(this.queueOffset + this.queuePageSize, this.queueTotal);
      return `${from.toLocaleString()}–${to.toLocaleString()} of ${this.queueTotal.toLocaleString()}`;
    },

    // SQLite timestamps carry no zone and are UTC (formatDate reads them so).
    queueDate(value: unknown): string {
      return value ? this.formatDate(String(value)) : '';
    },

    /** Entering the Queue page starts from the first page of the selected status and refreshes it every 10 s. */
    openQueuePage(): void {
      this.queueOffset = 0;
      this.queueJobs = [];
      this.queueTotal = 0;
      this.queueCounts = {};
      clearInterval(this.queueTimer ?? undefined);
      this.queueTimer = setInterval(() => this.queueTick(), 10000);
      void this.fetchQueue();
      void this.fetchQueueHours();
    },

    /**
     * Refreshes the Queue page (its 10-second tick, and at once when the browser tab is shown again); skipped while
     * Auto-refresh is off, a load runs, the browser tab is hidden or the dashboard is leaving.
     */
    queueTick(): void {
      if (!this.autoRefresh || this.queueInFlight || document.hidden || this.loggingOut || api.redirecting) return;
      void this.fetchQueue({ background: true });
      void this.fetchQueueHours();
    },

    /** Loads the throughput chart; unchanged data keeps the array so the chart is not redrawn. */
    async fetchQueueHours(): Promise<void> {
      try {
        const res = await api.request('/api/stats/queue-hourly');
        if (res.status === 401) return;
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        const next = ((data.hours || []) as QueueHourlyStats[]).map(h => ({ date: String(h.hour), completed: Number(h.completed) || 0, failed: Number(h.failed) || 0 }));
        if (JSON.stringify(next) !== JSON.stringify(this.queueHours)) this.queueHours = next;
        this.queueHoursError = false;
      } catch (e) {
        this.queueHoursError = true;
        console.error('Failed to load queue throughput', e);
      } finally {
        this.queueHoursLoading = false;
      }
    },

    /** Leaving the Queue page stops the refresh and drops a request in flight. */
    leaveQueuePage(): void {
      clearInterval(this.queueTimer ?? undefined);
      this.queueTimer = null;
      this.queueSeq++;
      this.queueInFlight = false;
      this.queueLoading = false;
    },

    setQueueStatus(status: string): void {
      if (this.queueStatus === status) return;
      this.queueStatus = status;
      this.queueOffset = 0;
      this.queueJobs = [];
      this.queueTotal = 0;
      void this.fetchQueue();
    },

    queuePage(direction: number): void {
      const next = this.queueOffset + direction * this.queuePageSize;
      if (next < 0 || next >= this.queueTotal) return;
      this.queueOffset = next;
      void this.fetchQueue();
    },

    // Loads the current page, plus a one-row request per other status for its count.
    async fetchQueue(options: { background?: boolean } = {}): Promise<void> {
      const background = Boolean(options?.background);
      const seq = ++this.queueSeq;
      const status = this.queueStatus;
      const base = '/api/queue?status=' + status + '&limit=' + this.queuePageSize + '&offset=' + this.queueOffset;
      this.queueInFlight = true;
      if (!background) this.queueLoading = true;
      try {
        const others = this.queueStatuses.map(s => s.id).filter(id => id !== status);
        const [res, ...countRes] = await Promise.all([
          api.request(base),
          ...others.map(id => api.request('/api/queue?status=' + id + '&limit=1').catch(() => null))
        ]);
        if (seq !== this.queueSeq) return;
        if (res.status === 401) return;
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        const counts: Record<string, number> = { ...this.queueCounts, [status]: Number(data.total) || 0 };
        for (let i = 0; i < others.length; i++) {
          if (countRes[i] && countRes[i]!.ok) counts[others[i]] = Number((await countRes[i]!.json()).total) || 0;
        }
        if (seq !== this.queueSeq) return;
        this.queueJobs = data.jobs || [];
        this.queueTotal = Number(data.total) || 0;
        this.queueCounts = counts;
        this.queueError = false;
      } catch (e) {
        if (seq !== this.queueSeq) return;
        this.queueError = true;
        console.error('Failed to load queue', e);
      } finally {
        if (seq === this.queueSeq) { this.queueInFlight = false; this.queueLoading = false; }
      }
    },

    async queueJobAction(action: string, id?: string): Promise<void> {
      if (action === 'retry') await this.retryFailedJobs(id);
      else await this.dismissFailedJobs(id);
      if (this.tab === 'queue') {
        await this.fetchQueue();
        if (this.tab === 'queue' && this.queueJobs.length === 0 && this.queueOffset > 0) {
          this.queueOffset = Math.max(0, this.queueOffset - this.queuePageSize);
          await this.fetchQueue();
        }
      } else if (this.tab === 'inbox') {
        await this.fetchInbox();
        void this.fetchHealth();
      }
    },

    async fetchFailedJobs(): Promise<void> {
      if (!this.stats.queueFailedCount) { this.failedJobs = []; return; }
      try {
        const res = await api.request('/api/queue?status=failed&limit=50');
        if (res.ok) this.failedJobs = (await res.json()).jobs || [];
      } catch (e) { console.error('Failed to load failed jobs', e); }
    },

    async retryFailedJobs(id?: string): Promise<void> {
      if (this.failedJobsBusy) return;
      this.failedJobsBusy = true;
      try {
        const res = await api.request(id ? '/api/queue/' + encodeURIComponent(id) + '/retry' : '/api/queue/retry-all', { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Retry failed');
        this.notify(`Requeued ${data.requeued}, skipped ${data.skipped} (already pending)`, 'success');
        await this.fetchStats();
      } catch (e) {
        this.notify((e as Error).message, 'error');
      } finally { this.failedJobsBusy = false; }
    },

    // Delete one FAILED job, or all of them when no id is given.
    async dismissFailedJobs(id?: string): Promise<void> {
      if (this.failedJobsBusy) return;
      if (!id && !await this.askConfirm({
        title: 'Dismiss failed jobs',
        message: `Dismiss ${this.stats.queueFailedCount} failed ${this.stats.queueFailedCount === 1 ? 'job' : 'jobs'}? They are deleted from the queue and will not be retried.`,
        details: [
          'Deleted: ' + plural(this.stats.queueFailedCount, 'failed job') + ' of every rule',
          'Kept: their audit log entries; Retry all failed requeues them instead'
        ],
        confirmLabel: 'Dismiss jobs',
        tone: 'danger'
      })) return;
      this.failedJobsBusy = true;
      try {
        const res = await api.request(id ? '/api/queue/' + encodeURIComponent(id) : '/api/queue/failed', { method: 'DELETE' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Dismiss failed');
        this.notify(`Dismissed ${data.deleted} failed ${data.deleted === 1 ? 'job' : 'jobs'}`, 'success');
        await this.fetchStats();
      } catch (e) {
        this.notify((e as Error).message, 'error');
      } finally { this.failedJobsBusy = false; }
    },
  } satisfies ThisType<App>;
}
