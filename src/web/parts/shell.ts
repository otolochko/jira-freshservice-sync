import type { ApiClient } from '../apiClient.js';
import type { DashboardRefs } from '../alpine.js';
import type { App } from '../app.js';
import { parseHash, parseTraceHash, serializeHash, TABS } from '../urlState.js';

/**
 * The app shell: navigation, sidebar, theme, session and logout, and init(), which Alpine calls once (no other part
 * defines one): it restores the saved tab, registers the watchers, loads everything and starts the 4-second poll.
 * The poll always refreshes the engine state and (every fourth tick) the health report; the page shown refreshes
 * only while Auto-refresh is on.
 */
export function shellPart(api: ApiClient) {
  return {
    tab: 'dashboard' as string,
    // The first four destinations are pinned to the mobile bar. The rest appear under More.
    navItems: [
      { id: 'dashboard', label: 'Overview', title: 'Overview', icon: 'icon-chart-pie' },
      { id: 'inbox', label: 'Inbox', title: 'Inbox', icon: 'icon-inbox' },
      { id: 'integrations', label: 'Sync rules', title: 'Sync rules', section: 'Synchronization', icon: 'icon-sliders-horizontal' },
      { id: 'links', label: 'Synced issues', title: 'Synced issues', icon: 'icon-link' },
      { id: 'queue', label: 'Queue', title: 'Queue', icon: 'icon-layers' },
      { id: 'migration', label: 'Bulk migration', title: 'Bulk migration', icon: 'icon-history' },
      { id: 'logs', label: 'Activity logs', title: 'Activity logs', section: 'Monitoring', icon: 'icon-list-checks' },
      { id: 'alerts', label: 'Notifications', title: 'Notifications', icon: 'icon-bell' },
      { id: 'connections', label: 'Connections', title: 'Connections', section: 'Configuration', icon: 'icon-plug' },
      { id: 'settings', label: 'Settings', title: 'Settings', icon: 'icon-settings' }
    ],
    sidebarCollapsed: (() => { try { return localStorage.getItem('syncHub.sidebarCollapsed') === '1'; } catch (_e) { return false; } })(),
    theme: document.documentElement.classList.contains('light') ? 'light' : 'dark',
    canLogout: false,
    loggingOut: false,
    // Only a stored '0' turns it off, so a missing or unreadable value keeps the pages refreshing.
    autoRefresh: (() => { try { return localStorage.getItem('syncHub.autoRefresh') !== '0'; } catch (_e) { return true; } })(),

    /** Title of the tab shown, for the page heading ('' for an unknown tab). */
    get currentTabTitle(): string {
      return this.navItems.find(item => item.id === this.tab)?.title ?? '';
    },

    /** Whether the tab shown is one of the destinations under More in the mobile bar. */
    get moreNavActive(): boolean {
      return this.navItems.slice(4).some(item => item.id === this.tab);
    },

    async fetchSession(): Promise<void> {
      try {
        const res = await api.request('/api/session');
        if (res.ok) {
          const data = await res.json();
          this.canLogout = Boolean(data?.canLogout);
        }
      } catch (e) {
        console.error('Failed to check session state', e);
      }
    },

    async logout(): Promise<void> {
      if (this.loggingOut) return;
      this.loggingOut = true;
      try {
        await api.request('/api/logout', { method: 'POST' });
      } catch (e) {
        console.error('Failed to log out', e);
      } finally {
        api.redirectToLogin(false);
      }
    },

    /**
     * Applies the URL hash to the state: the tab, and for the Audit logs tab its filters, or the Admin changes or Debug
     * traces view with its filters (an unknown tab or invalid value is ignored). Returns whether the hash named a tab.
     * Reads `location` when called.
     */
    applyHash(): boolean {
      if (typeof location === 'undefined') return false;
      const { tab, filters, admin } = parseHash(location.hash);
      if (!tab) return false;
      this.tab = tab;
      const traces = parseTraceHash(location.hash);
      if (tab === 'logs' && admin) {
        this.setAdminAuditFilters(admin);
        this.logView = 'admin';
      } else if (tab === 'logs' && traces) {
        this.setTraceFilters(traces);
        this.logView = 'traces';
      } else if (tab === 'logs') this.setLogFilters(filters);
      return true;
    },

    /**
     * Writes the tab and the Audit logs filters (or the Admin changes or Debug traces view and its filters) to the hash. 'push' (a tab change) adds a history entry,
     * 'replace' (a filter change, only within the tab the hash names) and 'init' rewrite the current one.
     * Nothing is written when the hash already says the same, so applying a URL never adds an entry.
     */
    syncUrl(mode: 'push' | 'replace' | 'init'): void {
      if (typeof location === 'undefined' || typeof history === 'undefined') return;
      try {
        const desired = serializeHash(this.tab, this.logFilters, this.logView === 'admin' ? this.adminAuditFilters : null, this.logView === 'traces' ? this.traceFilters : null);
        const current = parseHash(location.hash);
        if (current.tab && serializeHash(current.tab, current.filters, current.admin, parseTraceHash(location.hash)) === desired) return;
        if (mode === 'push') history.pushState(null, '', desired);
        else if (mode === 'init' || current.tab === this.tab) history.replaceState(null, '', desired);
      } catch (_e) { /* the URL cannot be changed here */ }
    },

    async init(): Promise<void> {
      try {
        const savedTab = localStorage.getItem('syncHub.activeTab');
        if ((TABS as readonly (string | null)[]).includes(savedTab)) {
          this.tab = savedTab!;
        }
      } catch (_e) { /* storage unavailable */ }
      // A tab (and the Audit logs filters) in the URL wins over the saved tab.
      this.applyHash();
      this.$watch('tab', (tab, previous) => {
        try { localStorage.setItem('syncHub.activeTab', tab); } catch (_e) { /* storage unavailable */ }
        this.syncUrl('push');
        window.scrollTo?.(0, 0);
        if (tab === 'logs') void this.loadLogView();
        if (tab === 'connections') void this.fetchConnections();
        // Whether the saved alert destinations can be read changes only with a restart; an open dashboard outlives one.
        if (tab === 'alerts' && !this.notificationBusy) void this.fetchNotificationSettings();
        // The linked counts of the rule rows (and the delete question) come from the rule list's summary.
        if (tab === 'integrations' || tab === 'dashboard' || tab === 'alerts') void this.fetchIntegrations();
        if (tab === 'links') this.openLinksPage();
        else if (previous === 'links') this.leaveLinksPage();
        if (tab === 'queue') this.openQueuePage();
        else if (previous === 'queue') this.leaveQueuePage();
        if (tab === 'inbox') this.openInboxPage();
        else if (previous === 'inbox') this.leaveInboxPage();
        // The poll reloads the migration list only while a migration runs, and these pages not at all while
        // Auto-refresh is off, so entering one loads it once.
        if (tab === 'migration') void this.fetchMigrationTasks();
        if (tab === 'dashboard') {
          void this.fetchDailyStats({ background: true });
          void this.fetchRecentRuns();
        }
        if (tab === 'settings') {
          void this.fetchHealth();
          void this.fetchMaintenanceWindows();
        }
      });
      if (this.tab === 'links') void this.fetchLinks();
      if (this.tab === 'queue') this.openQueuePage();
      if (this.tab === 'inbox') void this.fetchInbox();
      // The filters apply at once; the search box follows typing after a pause. Only the Audit logs tab loads them,
      // and not while it shows the Admin changes or the Debug traces.
      this.$watch('logSearch', () => this.scheduleLogSearch());
      this.$watch('logQuery', () => {
        if (this.tab === 'logs' && this.logShowsRuns) void this.fetchLogs();
        this.syncUrl('replace');
      });
      // Back and forward (and an edited hash) apply the URL to the state; the watchers then find the URL already matching.
      // No watcher sees the view, the Admin changes filters or the Debug traces filters, so the list the URL shows is loaded here.
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('popstate', () => {
          const wasRuns = this.logShowsRuns;
          if (!this.applyHash() || this.tab !== 'logs') return;
          if (!this.logShowsRuns || !wasRuns) void this.loadLogView();
        });
      }
      this.syncUrl('init');
      this.$watch('sidebarCollapsed', (collapsed) => {
        try { localStorage.setItem('syncHub.sidebarCollapsed', collapsed ? '1' : '0'); } catch (_e) { /* storage unavailable */ }
      });

      // Synchronize modal state flags with native HTML <dialog> elements
      const syncDialog = (dialogRef: keyof DashboardRefs, isOpen: boolean) => {
        const dlg = this.$refs[dialogRef] as HTMLDialogElement | undefined;
        if (!dlg) return;
        if (isOpen && !dlg.open) {
          dlg.showModal();
        } else if (!isOpen && dlg.open) {
          dlg.close();
        }
      };

      this.$watch('wizardOpen', (open) => syncDialog('wizardDialog', open));
      this.$watch('fieldSettingsModalOpen', (open) => syncDialog('fieldSettingsDialog', open));
      this.$watch('importModalOpen', (open) => syncDialog('importDialog', open));
      this.$watch('connectionModalOpen', (open) => syncDialog('connectionDialog', open));
      this.$watch('migrationDetailsModalOpen', (open) => syncDialog('migrationDetailsDialog', open));
      this.$watch('previewModalOpen', (open) => syncDialog('previewDialog', open));
      this.$watch('routingModalOpen', (open) => syncDialog('routingDialog', open));
      this.$watch('csvLinkOpen', (open) => syncDialog('csvLinkDialog', open));
      this.keepToastsAboveDialogs();

      await Promise.all([
        this.fetchSession(),
        this.fetchStats(),
        this.fetchHealth(),
        this.fetchMaintenanceWindows(),
        this.fetchDailyStats(),
        this.fetchConnections(),
        this.fetchRetentionSettings(),
        this.fetchTraceRetentionSettings(),
        this.fetchBackupSettings(),
        this.fetchNotificationSettings(),
        this.fetchIntegrations(),
        this.tab === 'logs' ? this.loadLogView() : undefined,
        this.fetchRecentRuns(),
        this.fetchMigrationTasks()
      ]);

      // A hidden browser tab skips the ticks; showing it again refreshes at once instead of at the next tick.
      if (typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', () => {
          if (document.hidden || this.loggingOut || api.redirecting) return;
          void this.fetchStats();
          void this.fetchHealth();
          this.refreshPage(true);
        });
      }
      // Auto-polling interval
      setInterval(() => this.pollTick(), 4000);
    },

    /**
     * One tick of the 4-second poll. The engine state (stats) and, every fourth tick, the health report (the Inbox
     * badge, the maintenance banner, the rule rows' poll times) refresh whatever Auto-refresh says; the page shown
     * refreshes only while it is on. Nothing runs while the browser tab is hidden or the dashboard is leaving.
     */
    pollTick(): void {
      if (document.hidden || this.loggingOut || api.redirecting) return;
      // The rule editor's schedule preview reads this clock (no timer of its own).
      if (this.wizardOpen) this.scheduleClock = Date.now();
      void this.fetchStats();
      if (++this.healthTick % 4 === 0) {
        void this.fetchHealth();
        if (this.tab === 'inbox' && this.autoRefresh) void this.fetchInbox();
        if (this.tab === 'settings' && this.autoRefresh) void this.fetchMaintenanceWindows();
      }
      this.refreshPage(false);
    },

    /**
     * Reloads the page shown while Auto-refresh is on: on each tick, and at once when the browser tab is shown again
     * (`returning`). On a tick Bulk migration reloads only while a migration is queued, running, pausing or cancelling, and the
     * Inbox and the Queue page are left to the health refresh and their own 10-second tick.
     */
    refreshPage(returning: boolean): void {
      if (!this.autoRefresh) return;
      if (this.tab === 'dashboard') {
        if (returning || this.healthTick % 4 === 0) void this.fetchIntegrations();
        void this.fetchDailyStats({ background: true });
        void this.fetchRecentRuns();
      }
      // The Debug traces are not refreshed by the poll: only a view change, a filter or the explicit refresh loads them.
      if (this.tab === 'logs' && this.logView !== 'traces') void this.loadLogView();
      if (this.tab === 'migration' && (returning || this.migrationInProgress)) void this.fetchMigrationTasks();
      if (!returning) return;
      if (this.tab === 'inbox') void this.fetchInbox();
      if (this.tab === 'queue') this.queueTick();
      if (this.tab === 'connections') void this.fetchConnections();
      if (this.tab === 'settings') void this.fetchMaintenanceWindows();
    },

    /** Explicit refresh is independent of polling and never reloads an editable settings form. */
    refreshCurrentPage(): void {
      switch (this.tab) {
        case 'dashboard':
          void this.fetchStats();
          void this.fetchHealth();
          void this.fetchIntegrations();
          void this.fetchConnections();
          void this.fetchDailyStats();
          void this.fetchRecentRuns();
          break;
        case 'queue':
          void this.fetchQueue();
          void this.fetchQueueHours();
          break;
        case 'inbox': void this.fetchInbox(); break;
        case 'migration': void this.fetchMigrationTasks(); break;
        case 'logs': void this.loadLogView(); break;
        case 'settings':
          void this.fetchHealth();
          void this.fetchMaintenanceWindows();
          break;
      }
    },

    /** Turns the page refreshes on or off and keeps the choice in this browser. */
    setAutoRefresh(on: boolean): void {
      this.autoRefresh = on;
      try { localStorage.setItem('syncHub.autoRefresh', on ? '1' : '0'); } catch (_e) { /* storage unavailable */ }
    },

    toggleTheme(): void {
      this.theme = this.theme === 'dark' ? 'light' : 'dark';
      const root = document.documentElement;
      root.classList.remove('dark', 'light');
      root.classList.add(this.theme);
      try { localStorage.setItem('theme', this.theme); } catch (_e) { /* storage unavailable */ }
      const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
      if (meta) meta.content = this.theme;
    },
  } satisfies ThisType<App>;
}
