import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { AdminAuditEntry, AdminAuditPage } from '../dto.js';
import { adminAuditFilterQuery, encodeQuery, NO_ADMIN_FILTERS, type AdminAuditFilters } from '../urlState.js';

const ADMIN_AUDIT_PAGE_SIZE = 50;

/**
 * The Admin changes view of the Activity logs tab (`logView === 'admin'`): who changed what through the management API,
 * newest first (GET /api/audit/admin), with exact-value filters applied from a form and cursor paging. It loads only
 * while it is shown (the tab watcher, `refreshPage`, `refreshCurrentPage`), never alongside the sync runs.
 */
export function adminAuditPart(api: ApiClient) {
  return {
    adminAuditEntries: [] as AdminAuditEntry[],
    /** Where "Load older" continues (`nextCursor` of the last page); null when nothing older matches. */
    adminAuditCursor: null as number | null,
    adminAuditLoading: false,
    adminAuditLoadingOlder: false,
    /** Why the list could not be loaded ('' when it could). */
    adminAuditError: '',
    /** The filters the list is loaded with (applied); the form edits `adminAuditForm` until it is applied. */
    adminAuditFilters: { ...NO_ADMIN_FILTERS } as AdminAuditFilters,
    adminAuditForm: { ...NO_ADMIN_FILTERS } as AdminAuditFilters,
    /** Query string of the filters the list was loaded for, and its generation: an answer for an older one is dropped. */
    adminAuditQuery: '',
    adminAuditSeq: 0,
    adminAuditFetchingQuery: null as string | null,

    /** From after To in the applied filters: the server would refuse the query (400), so it is not sent. */
    get adminAuditRangeInvalid(): boolean {
      const { from, to } = this.adminAuditFilters;
      return Boolean(from && to && from > to);
    },

    get adminAuditFiltersActive(): boolean {
      return Boolean(adminAuditFilterQuery(this.adminAuditFilters));
    },

    get adminAuditSummary(): string {
      if (this.adminAuditError) return this.adminAuditError;
      const count = this.adminAuditEntries.length === 1 ? '1 change' : this.adminAuditEntries.length + ' changes';
      return this.adminAuditFiltersActive ? 'Found ' + count + (this.adminAuditCursor === null ? '' : ' so far') + ' matching the filters' : 'Loaded the latest ' + count;
    },

    get adminAuditEmptyText(): string {
      if (this.adminAuditError) return this.adminAuditError;
      if (this.adminAuditCursor !== null) return 'No matches yet. Load older changes to keep looking.';
      return this.adminAuditFiltersActive ? 'No matching changes.' : 'No administrative changes recorded yet.';
    },

    /** Distinct values of a column among the loaded entries: suggestions for the filter inputs, which accept any value. */
    adminAuditValues(key: 'action' | 'actor' | 'resourceType'): string[] {
      return [...new Set(this.adminAuditEntries.map(entry => entry[key] || '').filter(Boolean))].sort();
    },

    /** The resource of an entry: its type and id, a rule named when it is loaded. */
    adminAuditResource(entry: AdminAuditEntry): string {
      if (!entry.resourceType && !entry.resourceId) return '-';
      const rule = entry.resourceType === 'integration' && entry.resourceId ? this.integrations.find(item => item.id === entry.resourceId) : undefined;
      return [entry.resourceType, rule ? rule.name : entry.resourceId].filter(Boolean).join(' · ');
    },

    /** The secret-free summary the server recorded, as `key: value` pairs; '' when there is none. */
    adminAuditSummaryText(entry: AdminAuditEntry): string {
      return Object.entries(entry.summary || {})
        .map(([key, value]) => key + ': ' + (typeof value === 'string' ? value : JSON.stringify(value)))
        .join(' · ');
    },

    /**
     * Loads the newest page for the applied filters. A changed filter query starts a new list (an answer for the old one
     * is dropped); a refresh of the same query keeps entries loaded with "Load older" while the new page connects to them.
     */
    async fetchAdminAudit(): Promise<void> {
      const query = adminAuditFilterQuery(this.adminAuditFilters);
      if (query !== this.adminAuditQuery) {
        this.adminAuditQuery = query;
        this.adminAuditSeq++;
        this.adminAuditEntries = [];
        this.adminAuditCursor = null;
        this.adminAuditLoadingOlder = false;
        this.adminAuditFetchingQuery = null;
        this.adminAuditError = '';
      } else if (this.adminAuditFetchingQuery === query) return;
      if (this.adminAuditRangeInvalid) {
        this.adminAuditError = 'The From date is after the To date: pick a range that ends on or after its first day.';
        this.adminAuditLoading = false;
        return;
      }
      const seq = this.adminAuditSeq;
      this.adminAuditFetchingQuery = query;
      this.adminAuditLoading = true;
      try {
        const res = await api.request('/api/audit/admin?' + encodeQuery([['limit', String(ADMIN_AUDIT_PAGE_SIZE)]]) + (query ? '&' + query : ''));
        if (seq !== this.adminAuditSeq || res.status === 401) return;
        if (!res.ok) {
          // Shown in the list rather than as a notice: the 4-second refresh would repeat a notice.
          let reason = 'HTTP ' + res.status;
          try { reason = (await res.json()).error || reason; } catch (_e) { /* not JSON */ }
          if (seq === this.adminAuditSeq) this.adminAuditError = 'Admin changes could not be loaded: ' + reason + '.';
          return;
        }
        const data: AdminAuditPage = await res.json();
        if (seq !== this.adminAuditSeq) return;
        this.adminAuditError = '';
        const entries = data.entries || [];
        const latest = new Set(entries.map(entry => entry.id));
        // Entries loaded with "Load older" stay while the newest page still connects to them; otherwise the list restarts.
        if (this.adminAuditEntries.some(entry => latest.has(entry.id))) {
          this.adminAuditEntries = entries.concat(this.adminAuditEntries.filter(entry => !latest.has(entry.id)));
        } else {
          this.adminAuditEntries = entries;
          this.adminAuditCursor = data.nextCursor ?? null;
        }
      } catch (e) {
        console.error('Failed to load admin changes', e);
        if (seq === this.adminAuditSeq) this.adminAuditError = 'Admin changes could not be loaded: ' + (e as Error).message + '.';
      } finally {
        if (seq === this.adminAuditSeq) {
          this.adminAuditLoading = false;
          this.adminAuditFetchingQuery = null;
        }
      }
    },

    /** Loads the entries below the cursor of the list, for the filters the list was loaded with. */
    async loadOlderAdminAudit(): Promise<void> {
      if (this.adminAuditCursor === null || this.adminAuditLoadingOlder) return;
      const seq = this.adminAuditSeq;
      this.adminAuditLoadingOlder = true;
      try {
        const page = encodeQuery([['limit', String(ADMIN_AUDIT_PAGE_SIZE)], ['cursor', String(this.adminAuditCursor)]]);
        const res = await api.request('/api/audit/admin?' + page + (this.adminAuditQuery ? '&' + this.adminAuditQuery : ''));
        if (seq !== this.adminAuditSeq || res.status === 401) return;
        if (!res.ok) {
          let reason = 'HTTP ' + res.status;
          try { reason = (await res.json()).error || reason; } catch (_e) { /* not JSON */ }
          throw new Error(reason);
        }
        const data: AdminAuditPage = await res.json();
        if (seq !== this.adminAuditSeq) return;
        const known = new Set(this.adminAuditEntries.map(entry => entry.id));
        this.adminAuditEntries = this.adminAuditEntries.concat((data.entries || []).filter(entry => !known.has(entry.id)));
        this.adminAuditCursor = data.nextCursor ?? null;
      } catch (e) {
        console.error('Failed to load older admin changes', e);
        if (seq === this.adminAuditSeq) this.notify('Older admin changes could not be loaded: ' + (e as Error).message, 'error');
      } finally {
        if (seq === this.adminAuditSeq) this.adminAuditLoadingOlder = false;
      }
    },

    /** Applies the filter form (values trimmed), writes them to the URL and loads the list for them. */
    applyAdminAuditFilters(): void {
      const form = this.adminAuditForm;
      this.adminAuditFilters = {
        action: form.action.trim(), actor: form.actor.trim(), resourceType: form.resourceType.trim(), resourceId: form.resourceId.trim(),
        from: form.from, to: form.to
      };
      this.adminAuditForm = { ...this.adminAuditFilters };
      this.syncUrl('replace');
      if (this.tab === 'logs' && this.logView === 'admin') void this.fetchAdminAudit();
    },

    clearAdminAuditFilters(): void {
      this.adminAuditForm = { ...NO_ADMIN_FILTERS };
      this.applyAdminAuditFilters();
    },

    /** Sets the applied filters and the form at once (the URL); loads nothing, the caller does. */
    setAdminAuditFilters(filters: AdminAuditFilters): void {
      this.adminAuditFilters = { ...filters };
      this.adminAuditForm = { ...filters };
    },
  } satisfies ThisType<App>;
}
