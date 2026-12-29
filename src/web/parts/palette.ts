import type { ApiClient } from '../apiClient.js';
import type { App } from '../app.js';
import type { LinkRow } from '../dto.js';

/** What choosing a palette entry does. Every kind only navigates or fills a form in; none sends a write. */
export type PaletteKind = 'page' | 'rule' | 'connection' | 'pair' | 'manualSync';

/** One entry of the command palette. */
export interface PaletteItem {
  /** Unique within the list (the x-for key). */
  key: string;
  /** Position in paletteItems: the highlighted entry (paletteActive) and the option's element id. */
  index: number;
  /** The listbox section: Pages, Rules, Connections, Synced pairs or Actions. */
  section: string;
  kind: PaletteKind;
  label: string;
  /** Muted text after the label ('' for none). */
  detail: string;
  icon: string;
  /** The tab (page), rule id, connection id, pair id or the record of a manual sync. */
  target: string;
  /** The synced pair (kind 'pair'). */
  pair?: LinkRow;
}

/** The consecutive entries of one section, for a role="group" of the listbox. */
export interface PaletteGroup {
  label: string;
  items: PaletteItem[];
}

const SEARCH_DELAY_MS = 300;
const PAIR_LIMIT = 8;
const JIRA_KEY = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;
const FRESH_ID = /^#?[1-9]\d*$/;

/** The record a query names for a manual sync: a Jira key in capitals, a Freshworks ID without '#'; '' for none. */
function manualSyncRecord(query: string): string {
  const q = query.trim();
  if (FRESH_ID.test(q)) return q.replace(/^#/, '');
  if (JIRA_KEY.test(q)) return q.toUpperCase();
  return '';
}

/** Whether every search term occurs in one of the texts (case-insensitive); no terms match everything. */
function matches(terms: string[], ...texts: Array<string | null | undefined>): boolean {
  const text = texts.filter(Boolean).join(' ').toLowerCase();
  return terms.every(term => text.includes(term));
}

/**
 * The command palette (Ctrl+K or ⌘K, and the Search buttons of the sidebar, rail and mobile header): one top-level
 * `<dialog x-ref="paletteDialog">` that searches the tabs, rules and connections already loaded and, after a pause,
 * the synced pairs (GET /api/links?q=&limit=8). It opens only while no other dialog is open, closes before it acts and
 * only navigates through the existing helpers; Manual sync opens a dialog and focuses
 * "Run sync", it never sends the sync itself.
 */
export function palettePart(api: ApiClient) {
  return {
    paletteQuery: '',
    /** Pairs matching the current query; cleared whenever the query changes, so they never answer an older one. */
    paletteLinks: [] as LinkRow[],
    paletteLinksLoading: false,
    paletteLinksError: '',
    /** Sequence of the pair search; typing and closing bump it, so a late answer is dropped. */
    paletteSeq: 0,
    paletteTimer: null as number | null,
    /** Index of the highlighted entry in paletteItems. */
    paletteActive: 0,
    /** The shortcut shown on the Search buttons. */
    paletteShortcut: (() => { try { return /Mac|iPhone|iPad|iPod/.test(navigator.platform) ? '⌘K' : 'Ctrl+K'; } catch (_e) { return 'Ctrl+K'; } })(),

    /** The entries matching the query, in section order: Pages, Rules, Connections, Synced pairs, Actions. */
    get paletteItems(): PaletteItem[] {
      const terms = this.paletteQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
      const items: PaletteItem[] = [];
      const add = (item: Omit<PaletteItem, 'index'>) => { items.push({ ...item, index: items.length }); };
      for (const page of this.navItems) {
        if (matches(terms, page.label, page.id, page.id === 'logs' ? 'audit' : '')) add({ key: 'page:' + page.id, section: 'Pages', kind: 'page', label: page.label, detail: '', icon: page.icon, target: page.id });
      }
      for (const rule of this.integrations) {
        if (matches(terms, rule.name, rule.jiraProjectKey)) {
          add({ key: 'rule:' + rule.id, section: 'Rules', kind: 'rule', label: rule.name || 'Unnamed integration', detail: (rule.jiraProjectKey || '') + (rule.enabled ? '' : ' · Disabled'), icon: 'icon-sliders-horizontal', target: rule.id });
        }
      }
      // A rule whose configuration cannot be read cannot be edited: it opens the Integrations tab, where it can be deleted.
      for (const row of this.invalidIntegrations) {
        if (matches(terms, row.name)) add({ key: 'invalid:' + row.id, section: 'Rules', kind: 'page', label: row.name || 'Unnamed integration', detail: 'Configuration cannot be read', icon: 'icon-triangle-alert', target: 'integrations' });
      }
      for (const connection of this.connections) {
        const label = this.connectionLabel(connection);
        const type = connection.type === 'jira' ? 'Jira' : 'Freshworks';
        if (matches(terms, label, type)) add({ key: 'connection:' + connection.id, section: 'Connections', kind: 'connection', label, detail: type, icon: 'icon-plug', target: connection.id });
      }
      for (const pair of this.paletteLinks) {
        add({ key: 'pair:' + pair.id, section: 'Synced pairs', kind: 'pair', label: pair.jiraIssueKey + ' ⟷ #' + pair.freshTicketId, detail: [pair.integrationName, this.linkStateLabel(pair.state)].filter(Boolean).join(' · '), icon: 'icon-link', target: pair.id, pair });
      }
      const record = manualSyncRecord(this.paletteQuery);
      if (record) {
        add({ key: 'manual:' + record, section: 'Actions', kind: 'manualSync', label: 'Manual sync ' + (/^\d+$/.test(record) ? '#' + record : record), detail: 'Fills in the form, nothing is sent', icon: 'icon-refresh-cw', target: record });
      } else if (terms.length && matches(terms, 'Manual sync')) {
        add({ key: 'manual', section: 'Actions', kind: 'manualSync', label: 'Manual sync', detail: 'Open the form', icon: 'icon-refresh-cw', target: '' });
      }
      return items;
    },

    /** paletteItems split into its sections. */
    get paletteGroups(): PaletteGroup[] {
      const groups: PaletteGroup[] = [];
      for (const item of this.paletteItems) {
        const last = groups[groups.length - 1];
        if (last && last.label === item.section) last.items.push(item);
        else groups.push({ label: item.section, items: [item] });
      }
      return groups;
    },

    /**
     * Opens the palette with showModal(); true when it opened. Refused while it is open, while any other dialog is open
     * (the wizard, connection, field settings, import, preview, routing check, migration details, rule history, the diagnostic summary, the folder dialogs, manual sync or the confirmation), and while the
     * page is going to the login page or logging out. Hides the health popover first.
     */
    openPalette(): boolean {
      const dialog = this.$refs?.paletteDialog;
      if (!dialog || dialog.open || api.redirecting || this.loggingOut) return false;
      if (this.wizardOpen || this.connectionModalOpen || this.fieldSettingsModalOpen || this.importModalOpen || this.csvLinkOpen
        || this.previewModalOpen || this.routingModalOpen || this.migrationDetailsModalOpen || this.$refs?.ruleHistoryDialog?.open || this.$refs?.metadataCheckDialog?.open || this.$refs?.diagnosticDialog?.open || this.$refs?.confirmDialog?.open
        || this.$refs?.manualSyncDialog?.open || this.$refs?.ruleFolderDialog?.open || this.$refs?.ruleOrganizeDialog?.open) return false;
      try { document.getElementById('health-popover')?.hidePopover(); } catch (_e) { /* the popover is not shown */ }
      this.paletteActive = 0;
      dialog.showModal();
      return true;
    },

    /** Closes the palette and resets it at once (its close event resets it again, harmlessly). */
    closePalette(): void {
      const dialog = this.$refs?.paletteDialog;
      if (dialog?.open) dialog.close();
      this.onPaletteClosed();
    },

    /** The dialog's close event (Esc, backdrop, closePalette): clears the query and results and drops a pending search. */
    onPaletteClosed(): void {
      // A close event that arrives after the palette was opened again leaves the new search alone.
      if (this.$refs?.paletteDialog?.open) return;
      clearTimeout(this.paletteTimer ?? undefined);
      this.paletteTimer = null;
      this.paletteSeq++;
      this.paletteQuery = '';
      this.paletteLinks = [];
      this.paletteLinksLoading = false;
      this.paletteLinksError = '';
      this.paletteActive = 0;
    },

    /**
     * The window's keydown: Ctrl+K or ⌘K (no Shift, no Alt, no key repeat, not while composing) opens the palette, or
     * closes it when it is open. The default action (the browser's own search shortcut) is prevented only when the
     * palette acts; Ctrl+Shift+K (Firefox's Web Console) stays the browser's. Caps Lock still opens it (a capital K).
     */
    onPaletteHotkey(e: KeyboardEvent): void {
      // A non-Latin layout (Ukrainian, Russian, Greek) reports its own letter for the K key, so the physical key counts
      // then; a Latin layout (Dvorak, AZERTY) keeps its own letter, so its physical K never opens the palette.
      const isK = e.key === 'k' || e.key === 'K' || (e.code === 'KeyK' && !/^[a-z]$/i.test(e.key));
      if (!isK || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.repeat || e.isComposing) return;
      if (this.$refs?.paletteDialog?.open) {
        e.preventDefault();
        this.closePalette();
        return;
      }
      if (this.openPalette()) e.preventDefault();
    },

    /** The query changed: the highlight returns to the first entry and the pair search starts again after a pause. */
    onPaletteInput(): void {
      clearTimeout(this.paletteTimer ?? undefined);
      this.paletteTimer = null;
      this.paletteSeq++;
      this.paletteActive = 0;
      this.paletteLinks = [];
      this.paletteLinksError = '';
      const q = this.paletteQuery.trim().slice(0, 100);
      this.paletteLinksLoading = q.length >= 2;
      if (!this.paletteLinksLoading) return;
      this.paletteTimer = setTimeout(() => {
        this.paletteTimer = null;
        void this.fetchPaletteLinks(q);
      }, SEARCH_DELAY_MS);
    },

    /**
     * Searches the synced pairs (Jira key, or Freshworks ID with digits) through the read-only link list. Typing or
     * closing the palette drops a late answer; a 401 stays silent (the client is going to the login page).
     */
    async fetchPaletteLinks(q: string): Promise<void> {
      const seq = ++this.paletteSeq;
      this.paletteLinksLoading = true;
      this.paletteLinksError = '';
      try {
        const res = await api.request('/api/links?q=' + encodeURIComponent(q) + '&limit=' + PAIR_LIMIT);
        if (seq !== this.paletteSeq || res.status === 401) return;
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data: { links?: LinkRow[] } = await res.json();
        if (seq !== this.paletteSeq) return;
        this.paletteLinks = Array.isArray(data?.links) ? data.links.slice(0, PAIR_LIMIT) : [];
      } catch (e) {
        if (seq !== this.paletteSeq) return;
        this.paletteLinksError = 'Synced pairs could not be searched';
        console.error('Failed to search synced pairs', e);
      } finally {
        if (seq === this.paletteSeq) this.paletteLinksLoading = false;
      }
    },

    /** Keys of the search box: ArrowDown/ArrowUp (wrapping), Home and End move the highlight; Enter runs it. */
    onPaletteKeydown(e: KeyboardEvent): void {
      if (e.isComposing) return;
      const items = this.paletteItems;
      if (!items.length) return;
      const last = items.length - 1;
      const current = Math.min(Math.max(this.paletteActive, 0), last);
      let next: number;
      if (e.key === 'ArrowDown') next = current === last ? 0 : current + 1;
      else if (e.key === 'ArrowUp') next = current === 0 ? last : current - 1;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = last;
      else if (e.key === 'Enter') {
        e.preventDefault();
        this.runPaletteItem(items[current]);
        return;
      } else return;
      e.preventDefault();
      this.paletteActive = next;
      void this.$nextTick(() => { document.getElementById('palette-option-' + next)?.scrollIntoView({ block: 'nearest' }); });
    },

    /**
     * Runs an entry through the existing helpers, after closing the palette, so a dialog it opens is never nested in
     * it: a tab, the rule editor (the Integrations tab for a rule that is not loaded), the connection dialog, the
     * Synced issues tab with the pair expanded, or the Manual sync form filled in.
     */
    runPaletteItem(item: PaletteItem): void {
      this.closePalette();
      if (item.kind === 'page') this.tab = item.target;
      else if (item.kind === 'rule') this.openInboxRule(item.target);
      else if (item.kind === 'connection') this.openInboxConnection(item.target);
      else if (item.kind === 'pair' && item.pair) this.openLinksForPair(item.pair);
      else if (item.kind === 'manualSync') this.prefillManualSync(item.target);
    },

    /**
     * Opens the Manual sync dialog ('#42' becomes 42, a Jira key is put in capitals) and
     * focuses its "Run sync" button. The rule is chosen only when one rule is eligible, or the eligible one already
     * chosen is kept; otherwise Auto lets the server match it. Sends nothing: the sync has no confirmation and bypasses
     * the operating hours and the conflict policy, so the operator sends it.
     */
    prefillManualSync(query: string): void {
      if (this.isManualSyncing) return;
      this.manualSyncError = '';
      this.manualSyncKey = manualSyncRecord(query) || query.trim();
      this.manualSyncSource = /^\d+$/.test(this.manualSyncKey) ? 'fresh' : 'jira';
      const eligible = this.manualSyncIntegrations;
      if (eligible.length === 1) this.manualSyncIntegrationId = eligible[0].id;
      else if (!eligible.some(rule => rule.id === this.manualSyncIntegrationId)) this.manualSyncIntegrationId = '';
      void this.$nextTick(() => {
        const dialog = this.$refs?.manualSyncDialog;
        if (dialog && !dialog.open) dialog.showModal();
        if (this.manualSyncKey) this.$refs?.manualSyncButton?.focus();
      });
    },
  } satisfies ThisType<App>;
}
