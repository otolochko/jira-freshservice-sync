import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { QueueHoldKind, QueueHourlyStats, QueueJobHold, QueueListJob, QueueTier } from '../dto.js';
import type { ChartConfig, ChartDay } from '../lineChart.js';
import { plural } from './confirm.js';

/** The Queue page: throughput chart, job lists by status, job actions, retry and dismiss. */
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
    queueJobs: [] as QueueListJob[],
    queueTotal: 0,
    queueCounts: {} as Record<string, number>,
    queueOffset: 0,
    /** Filters of the list, sent to the server: a rule id, a tier name and (Pending only) a hold kind; '' is no filter. */
    queueRule: '',
    /** A rule filter for the next entry into the page (openQueueForRule): openQueuePage resets the filters, then takes it. */
    queueOpenRule: '',
    queueTier: '',
    queueHold: '',
    queueLoading: false,
    queueError: false,
    queueSeq: 0,
    queueInFlight: false,
    queueTimer: null as number | null,
    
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

    /** Opens the Queue page from another tab on one rule's jobs of a status. */
    openQueueForRule(id: string, status: string): void {
      this.queueOpenRule = id;
      this.queueStatus = status;
      this.tab = 'queue';
    },

    /** Entering the Queue page starts from the first page of the selected status, without filters (but openQueueForRule's rule), and refreshes it every 10 s. */
    openQueuePage(): void {
      this.queueRule = this.queueOpenRule;
      this.queueOpenRule = '';
      // The rule can be newer than the loaded list, and the filter would call it "Deleted rule".
      if (this.queueRule) void this.fetchIntegrations();
      this.queueTier = '';
      this.queueHold = '';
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

    /** Whether a filter that applies to the shown status is set ("Waiting for" counts on Pending only). */
    get queueFiltersActive(): boolean {
      return Boolean(this.queueRule || this.queueTier || (this.queueStatus === 'PENDING' && this.queueHold));
    },

    /** The rule filter's options: every rule by name; a selected id that no rule has any more stays as "Deleted rule". */
    queueRuleOptions(): Array<{ id: string; name: string }> {
      const options = [...this.integrations, ...this.invalidIntegrations].map(rule => ({ id: rule.id, name: rule.name || 'Unnamed rule' }));
      if (this.queueRule && !options.some(option => option.id === this.queueRule)) options.push({ id: this.queueRule, name: 'Deleted rule' });
      return options;
    },

    /** A filter select changed (its value is already in the state): back to the first page and load. */
    onQueueFilterChange(): void {
      this.queueOffset = 0;
      this.queueJobs = [];
      this.queueTotal = 0;
      void this.fetchQueue();
    },

    clearQueueFilters(): void {
      this.queueRule = '';
      this.queueTier = '';
      this.queueHold = '';
      this.onQueueFilterChange();
    },

    /** The rule and tier filters as a query string tail, plus the hold filter on the Pending list when `withHold`. */
    queueFilterQuery(withHold: boolean): string {
      let query = '';
      if (this.queueRule) query += '&integrationId=' + encodeURIComponent(this.queueRule);
      if (this.queueTier) query += '&tier=' + encodeURIComponent(this.queueTier);
      if (withHold && this.queueHold) query += '&hold=' + encodeURIComponent(this.queueHold);
      return query;
    },

    /** Columns of the list: five common ones, Waiting for and Not before (Pending) or Updated, Last error, and Failed's actions. */
    queueColspan(): number {
      return this.queueStatus === 'PENDING' || this.queueStatus === 'FAILED' ? 8 : 7;
    },

    /** The job's attempt limit: its retry budget once it has retried (12 for outages and authentication errors), else maxAttempts. */
    queueAttemptLimit(job: Pick<QueueListJob, 'maxAttempts' | 'retryBudget'>): number {
      return job.retryBudget || job.maxAttempts;
    },

    queueRuleName(job: QueueListJob): string {
      return job.rule ? job.rule.name : '—';
    },

    /** The muted line under the rule name. */
    queueRuleNote(job: QueueListJob): string {
      if (!job.rule) return '';
      if (job.rule.unreadable) return 'Configuration cannot be read';
      if (job.rule.enabled) return '';
      return job.status === 'PENDING' ? 'Off: the job ends without syncing when it runs' : 'Off';
    },

    queueTierLabel(job: QueueListJob): string {
      const labels: Record<QueueTier, string> = { MANUAL: 'Manual', DISCOVERY: 'Discovery', RESYNC: 'Resync', SWEEP: 'Sweep' };
      return job.tier ? labels[job.tier] : '—';
    },

    /** The holds of a Pending job; none for another status or a row without `wait`. */
    queueHoldsOf(job: QueueListJob): QueueJobHold[] {
      return job.wait ? job.wait.holds : [];
    },

    queueWaitReady(job: QueueListJob): boolean {
      return Boolean(job.wait && job.wait.ready);
    },

    queueHoldLabel(hold: QueueJobHold): string {
      const labels: Record<QueueHoldKind, string> = {
        MAINTENANCE: 'Maintenance', SCHEDULE: 'Operating schedule', RATE_LIMIT: 'Provider rate limit', CONNECTION: 'Connection unavailable',
        RECORD_BUSY: 'Record busy', RETRY: 'Retry after an error', DELAY: 'Scheduled for later'
      };
      return labels[hold.kind];
    },

    /** Amber for a wait, rose for what needs attention or follows an error; the label always says it too. */
    queueHoldDot(hold: QueueJobHold): string {
      return hold.kind === 'CONNECTION' || hold.kind === 'RETRY' ? 'bg-rose-400' : 'bg-amber-400';
    },

    /** What the hold means for this job; times follow the Local/UTC switch. */
    queueHoldText(hold: QueueJobHold, job: QueueListJob): string {
      const until = this.queueDate(hold.until);
      switch (hold.kind) {
        case 'MAINTENANCE': {
          const resumed = 'Waits until sync is resumed in Settings';
          return hold.detail ? hold.detail + (hold.until ? '. Ends ' + until : '. ' + resumed) : resumed;
        }
        case 'SCHEDULE': return hold.detail || "Postponed by the rule's operating schedule until " + until;
        case 'RATE_LIMIT': return hold.detail ? 'Paused for ' + hold.detail + ' until ' + until : "Parked until its site's rate-limit pause ends at " + until;
        case 'CONNECTION': return hold.detail ? hold.detail + '. Checked again every minute' : 'Checks its connections again at ' + until;
        case 'RECORD_BUSY': return hold.until ? 'Another sync held the record; checks again at ' + until : 'Another sync of the same record is running; waits until it ends';
        case 'RETRY': return 'Attempt ' + job.attempts + ' of ' + this.queueAttemptLimit(job) + ' failed; next try at ' + until;
        default: return 'Waits until ' + until;
      }
    },

    /** The label of the hold's button, or '' when the hold has none. */
    queueHoldButtonLabel(hold: QueueJobHold): string {
      if (hold.kind === 'MAINTENANCE') return 'Open Settings';
      if (hold.kind !== 'CONNECTION' || !hold.detail) return '';
      if (hold.fix === 'RULE') return 'Edit rule';
      return hold.fix === 'CONNECTIONS' ? 'Open Connections' : '';
    },

    /** True while a dialog is open: the hold buttons then do nothing (as `openErrorHint`). */
    queueOverlayOpen(): boolean {
      return Boolean(this.wizardOpen || this.connectionModalOpen || this.fieldSettingsModalOpen || this.importModalOpen || this.csvLinkOpen
        || this.previewModalOpen || this.routingModalOpen || this.migrationDetailsModalOpen || this.$refs?.ruleHistoryDialog?.open || this.$refs?.metadataCheckDialog?.open || this.$refs?.diagnosticDialog?.open || this.$refs?.confirmDialog?.open);
    },

    /**
     * The button of a hold: Settings (maintenance), the rule editor (the Sync rules tab when the rule is not
     * loaded) or Connections. Navigation only; no request is sent and nothing is saved.
     */
    openQueueHold(hold: QueueJobHold, job: QueueListJob): void {
      if (!this.queueHoldButtonLabel(hold) || this.queueOverlayOpen()) return;
      if (hold.kind === 'MAINTENANCE') { this.tab = 'settings'; return; }
      if (hold.fix === 'CONNECTIONS') { this.tab = 'connections'; return; }
      const rule = job.integrationId ? this.integrations.find(r => r.id === job.integrationId) : undefined;
      if (!rule) { this.tab = 'integrations'; return; }
      this.openWizardEdit(rule);
    },

    /** History, not a current hold: the last time the worker postponed the job without using an attempt. */
    queueDeferralText(job: QueueListJob): string {
      return job.lastDeferral ? 'Last deferred ' + this.queueDate(job.lastDeferral.at) + ': ' + job.lastDeferral.reason : '';
    },

    queueNotBeforeText(job: QueueListJob): string {
      if (job.wait && job.wait.ready) return 'Now';
      return job.wait && job.wait.notBefore ? this.queueDate(job.wait.notBefore) : 'Not known';
    },

    queueNotBeforeNote(job: QueueListJob): string {
      return job.wait && !job.wait.ready && job.wait.notBefore && job.wait.nextWindow ? 'Next working window' : '';
    },

    queueNotBeforeTitle(job: QueueListJob): string {
      return job.wait && !job.wait.ready && !job.wait.notBefore ? 'Ends when the condition under Waiting for is resolved' : '';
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

    // Loads the current page, plus a one-row request per other status for its count. The counts follow the rule and
    // priority filters only, so the Pending count also gets its own request while "Waiting for" narrows the list.
    async fetchQueue(options: { background?: boolean; clamped?: boolean } = {}): Promise<void> {
      const background = Boolean(options?.background);
      const seq = ++this.queueSeq;
      const status = this.queueStatus;
      const holdFiltered = status === 'PENDING' && Boolean(this.queueHold);
      const base = '/api/queue?status=' + status + '&limit=' + this.queuePageSize + '&offset=' + this.queueOffset + this.queueFilterQuery(status === 'PENDING');
      const countFilters = this.queueFilterQuery(false);
      let lastPageOffset: number | null = null;
      this.queueInFlight = true;
      if (!background) this.queueLoading = true;
      try {
        const counted = this.queueStatuses.map(s => s.id).filter(id => id !== status || holdFiltered);
        const [res, ...countRes] = await Promise.all([
          api.request(base),
          ...counted.map(id => api.request('/api/queue?status=' + id + '&limit=1' + countFilters).catch(() => null))
        ]);
        if (seq !== this.queueSeq) return;
        if (res.status === 401) return;
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        // While Waiting for narrows the list, its total is not the status count: that comes from its own request, and
        // the count shown before stays when that request fails.
        const counts: Record<string, number> = { ...this.queueCounts };
        if (!holdFiltered) counts[status] = Number(data.total) || 0;
        for (let i = 0; i < counted.length; i++) {
          if (countRes[i] && countRes[i]!.ok) counts[counted[i]] = Number((await countRes[i]!.json()).total) || 0;
        }
        if (seq !== this.queueSeq) return;
        this.queueJobs = data.jobs || [];
        this.queueTotal = Number(data.total) || 0;
        this.queueCounts = counts;
        this.queueError = false;
        // The matches moved away between refreshes: show the last page instead of an empty one.
        if (!this.queueJobs.length && this.queueTotal > 0 && this.queueOffset > 0) {
          lastPageOffset = Math.floor((this.queueTotal - 1) / this.queuePageSize) * this.queuePageSize;
        }
      } catch (e) {
        if (seq !== this.queueSeq) return;
        this.queueError = true;
        console.error('Failed to load queue', e);
      } finally {
        if (seq === this.queueSeq) { this.queueInFlight = false; this.queueLoading = false; }
      }
      if (lastPageOffset !== null && !options?.clamped && seq === this.queueSeq) {
        this.queueOffset = lastPageOffset;
        await this.fetchQueue({ background, clamped: true });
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


    async retryFailedJobs(id?: string): Promise<void> {
      if (this.failedJobsBusy) return;
      this.failedJobsBusy = true;
      try {
        const res = await api.request(id ? '/api/queue/' + encodeURIComponent(id) + '/retry' : '/api/queue/retry-all', { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Retry failed');
        this.notify(`Requeued ${data.requeued}, skipped ${data.skipped} (already pending)`
          + (data.maintenance ? '. ' + this.heldNote(data.maintenance) : data.held ? '. ' + plural(data.held, 'job') + (data.held === 1 ? ' waits' : ' wait') + ' for maintenance' : ''),
          data.maintenance || data.held ? 'info' : 'success');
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
