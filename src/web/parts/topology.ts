import type { App } from '../app.js';
import type { IntegrationRule } from '../dto.js';
import type { SyncDirection } from '../../types/index.js';
import {
  buildTopology, drawTopologyEdges, freshTargetLabel, NOT_ASSIGNED, topologyNeighbour, topologyNode,
  type TopologyBox, type TopologyIssue, type TopologyLayout, type TopologyNode, type TopologyRule, type TopologySide,
} from '../topology.js';
import { plural } from './confirm.js';

/** The two views of the Sync rules tab. */
export type RulesView = 'list' | 'map';
export type RuleStateFilter = 'all' | 'enabled' | 'disabled' | 'attention';

/** One row of the map's text alternative: everything a chip shows, in words. */
export interface TopologyRow {
  id: string;
  name: string;
  direction: string;
  jira: string;
  fresh: string;
  pairs: number;
  state: string;
}

/** One side of the selected rule in words (site, connection, project or target) and what is wrong with its connection. */
export interface TopologySideDetails {
  site: string;
  connection: string;
  target: string;
  /** '' for a readable connection; otherwise the words, with the connection row's fixed reason when it carries one. */
  problem: string;
}

/** What the details panel shows for the selected rule. */
export interface TopologyRuleDetails {
  rule: IntegrationRule;
  state: { label: string; priority: number };
  direction: string;
  pairs: number;
  issueType: string;
  jira: TopologySideDetails;
  fresh: TopologySideDetails;
}

const ZOOM_MIN = 0.5;
const ZOOM_MAX = 1.5;
const DOM_ID_PREFIX = 'topo-';

/** The words of a connection box's issue. */
const ISSUE_TEXT: Record<TopologyIssue, string> = { '': '', unreadable: 'Cannot be read', unassigned: 'Not assigned', missing: 'Not found' };

const sideName = (side: TopologySide): string => (side === 'jira' ? 'Jira' : 'Freshworks');
const px = (n: number): string => `${Math.round(n * 100) / 100}px`;

/** The layout id of a map element from its DOM id (`topologyDomId` reversed); null for another element or a malformed id. */
function layoutIdOf(target: EventTarget | null): string | null {
  const domId = (target as { id?: string } | null)?.id ?? '';
  if (!domId.startsWith(DOM_ID_PREFIX)) return null;
  try { return decodeURIComponent(domId.slice(DOM_ID_PREFIX.length)); } catch (_e) { return null; }
}

/** " in Jira Prod (acme.atlassian.net)": whose an endpoint is; '' for a node that has no connection label, no parentheses when the site adds nothing. */
function ownerOf(node: { connectionLabel?: string; siteLabel?: string }): string {
  if (node.connectionLabel === undefined) return '';
  return ` in ${node.connectionLabel}${node.siteLabel && node.siteLabel !== NOT_ASSIGNED ? ` (${node.siteLabel})` : ''}`;
}

/** The saved view of the Sync rules tab (`syncHub.rulesView`, only 'map' counts). */
function savedRulesView(): RulesView {
  try { return localStorage.getItem('syncHub.rulesView') === 'map' ? 'map' : 'list'; } catch (_e) { return 'list'; }
}

/**
 * The Sync rules tab's filters, List / Map switch and topology map. It makes no request: it reads what the tab already
 * holds (rules, their summary, connections, the health report) and the layout of src/web/topology.ts.
 */
export function topologyPart() {
  // The layout of the last inputs, so the many bindings of one render share one build; a new build only when a field
  // the layout depends on, or one of the rule objects, changed.
  let layoutCache: { key: string; rules: IntegrationRule[]; layout: TopologyLayout } | null = null;
  // The ids a selection leaves undimmed, for one layout and one selection; null when nothing is selected.
  let visibleCache: { layout: TopologyLayout; selectedId: string; visible: Set<string> | null } | null = null;
  // The one element of the map that is a tab stop, for one layout, remembered focus and selection.
  let tabStopCache: { layout: TopologyLayout; focusId: string; selectedId: string; id: string } | null = null;

  /** The ids a selection leaves lit, or null when nothing in the layout is selected. */
  function litIds(layout: TopologyLayout, selectedId: string): Set<string> | null {
    if (!visibleCache || visibleCache.layout !== layout || visibleCache.selectedId !== selectedId) {
      let visible: Set<string> | null = null;
      const chip = layout.rules.find(c => c.id === selectedId);
      const node = chip ? null : topologyNode(layout, selectedId);
      if (chip) {
        visible = new Set([chip.id]);
        for (const endpointId of [chip.jiraEndpointId, chip.freshEndpointId]) {
          const endpoint = layout.endpoints.find(e => e.id === endpointId);
          visible.add(endpointId);
          if (endpoint) { visible.add(endpoint.connectionNodeId); visible.add(endpoint.siteId); }
        }
      } else if (node) {
        const shared = new Set(node.ruleIds);
        visible = new Set([node.id, ...node.ruleIds.map(ruleId => 'rule:' + ruleId)]);
        for (const other of [...layout.sites, ...layout.connections, ...layout.endpoints]) {
          if (other.ruleIds.some(ruleId => shared.has(ruleId))) visible.add(other.id);
        }
      }
      visibleCache = { layout, selectedId, visible };
    }
    return visibleCache.visible;
  }

  return {
    rulesView: savedRulesView(),
    ruleSearch: '',
    ruleStateFilter: 'all' as RuleStateFilter,
    ruleDirectionFilter: '' as '' | SyncDirection,
    ruleConnectionFilter: '',
    /** The folder filter: '' for all rules, 'none' for rules without a folder, else a folder id (not kept between visits, like the others). */
    ruleFolderFilter: '',
    /** The tag filter: '' for all rules, else a tag (JFSHD-179). */
    ruleTagFilter: '',
    /** The layout element id (`rule:`, `site:`, `conn:`, `end:`) the map has selected; '' for none. */
    topologySelectedId: '',
    topologyZoom: 1,
    topologyTableOpen: false,
    /** The layout id of the map element that last had the focus; '' for none. The map is one tab stop (`topologyTabIndex`). */
    topologyFocusId: '',

    /** Switches between the list and the map (kept in this browser); the filters stay, the map selection ends. */
    setRulesView(view: RulesView): void {
      if (view !== 'list' && view !== 'map') return;
      this.rulesView = view;
      try { localStorage.setItem('syncHub.rulesView', view); } catch (_e) { /* storage unavailable */ }
      this.topologySelectedId = '';
    },

    /** Switches to the list from a button the switch hides, and moves the focus to the List radio so it is not lost. */
    showRulesList(): void {
      this.setRulesView('list');
      void this.$nextTick(() => this.$refs.rulesViewList?.focus());
    },

    /** The rules the filters keep, in the list's order. */
    get filteredIntegrations(): IntegrationRule[] {
      const needle = this.ruleSearch.trim().toLowerCase();
      const state = this.ruleStateFilter;
      const direction = this.ruleDirectionFilter;
      const connection = this.ruleConnectionFilter;
      const folder = this.ruleFolderFilter;
      const tag = this.ruleTagFilter;
      return this.integrations.filter((rule): boolean => {
        if (direction && rule.direction !== direction) return false;
        if (connection && rule.jiraConnectionId !== connection && rule.freshConnectionId !== connection) return false;
        if (state === 'enabled' && !rule.enabled) return false;
        if (state === 'disabled' && rule.enabled) return false;
        if (state === 'attention' && this.ruleStateOf(rule).priority > 1) return false;
        if (folder || tag) {
          const organization = this.ruleOrganizationOf(rule.id);
          if (folder === 'none' && organization.folderId && this.folderNameOf(organization.folderId)) return false;
          if (folder && folder !== 'none' && organization.folderId !== folder) return false;
          if (tag && !organization.tags.includes(tag)) return false;
        }
        if (!needle) return true;
        return [
          rule.name, rule.slug ?? '', rule.jiraProjectKey,
          rule.jiraConnectionId ? this.connectionName(rule.jiraConnectionId) : '',
          rule.freshConnectionId ? this.connectionName(rule.freshConnectionId) : '',
          freshTargetLabel(rule),
          this.ruleFolderLabel(rule), ...this.ruleOrganizationOf(rule.id).tags,
        ].some(text => (text ?? '').toLowerCase().includes(needle));
      });
    },

    get ruleFiltersActive(): boolean {
      return this.ruleSearch.trim() !== '' || this.ruleStateFilter !== 'all' || this.ruleDirectionFilter !== '' || this.ruleConnectionFilter !== ''
        || this.ruleFolderFilter !== '' || this.ruleTagFilter !== '';
    },

    clearRuleFilters(): void {
      this.ruleSearch = '';
      this.ruleStateFilter = 'all';
      this.ruleDirectionFilter = '';
      this.ruleConnectionFilter = '';
      this.ruleFolderFilter = '';
      this.ruleTagFilter = '';
    },

    /** The layout of the filtered rules over the loaded connections (rebuilt only when its inputs changed). */
    get topologyLayout(): TopologyLayout {
      const rules = this.filteredIntegrations;
      const rule = (r: IntegrationRule) => [r.id, r.name, r.direction, r.jiraProjectKey, r.jiraConnectionId, r.freshConnectionId, r.freshGroupId, r.freshDepartmentId, r.freshCompanyId, r.freshProductId, r.freshWorkspaceId].join('\u0001');
      const connection = (c: App['connections'][number]) => [c.id, c.name, c.type, c.unreadable, c.config?.baseUrl, c.config?.domain, c.config?.platform].join('\u0001');
      const key = rules.map(rule).join('\u0002') + '\u0003' + this.connections.map(connection).join('\u0002');
      if (layoutCache && layoutCache.key === key && layoutCache.rules.length === rules.length && rules.every((r, i) => r === layoutCache!.rules[i])) return layoutCache.layout;
      layoutCache = { key, rules, layout: buildTopology(rules, this.connections) };
      return layoutCache.layout;
    },

    /** The `topo-` DOM id of a layout element's button (the focus code and the markup share it); a DOM id holds no whitespace, so the layout id is percent-encoded. */
    topologyDomId(id: string): string {
      return DOM_ID_PREFIX + encodeURIComponent(id);
    },

    /** The selected rule's chip; null when nothing is selected, a node is, or the rule is filtered out. */
    get topologySelectedRule(): TopologyRule | null {
      const id = this.topologySelectedId;
      return id ? this.topologyLayout.rules.find(chip => chip.id === id) ?? null : null;
    },

    /** The selected site, connection or endpoint; null when none is selected or it is no longer in the layout. */
    get topologySelectedNode(): TopologyNode | null {
      const id = this.topologySelectedId;
      return id ? topologyNode(this.topologyLayout, id) : null;
    },

    /**
     * Selects a map element; selecting the selected one again clears it. A keyboard activation (a click event whose
     * detail is 0) moves the focus to the details panel; a pointer selection (or a line, which passes no event) keeps
     * the pointer's place and scrolls the details into view instead.
     */
    selectTopology(id: string, event?: { detail?: number }): void {
      if (this.topologySelectedId === id) {
        this.topologySelectedId = '';
        return;
      }
      this.topologySelectedId = id;
      const keyboard = event !== undefined && event.detail === 0;
      void this.$nextTick(() => {
        if (keyboard) this.$refs.topologyDetails?.focus();
        else this.$refs.topologyDetails?.scrollIntoView({ block: 'nearest' });
      });
    },

    /**
     * Clears the selection. The focus goes back to the element that was selected, when it is still drawn, only if it
     * was in the details panel or lost; focus on another element of the page stays there.
     */
    clearTopologySelection(): void {
      const id = this.topologySelectedId;
      this.topologySelectedId = '';
      if (!id) return;
      const active = document.activeElement;
      const details = this.$refs.topologyDetails;
      if (active && active !== document.body && !(details && details.contains(active))) return;
      void this.$nextTick(() => document.getElementById(this.topologyDomId(id))?.focus());
    },

    /**
     * Whether an element (a chip, site, connection or endpoint id) is dimmed by the selection. A selected rule leaves
     * its chip, its two endpoints and their connections and sites lit; a selected node leaves the rules that depend on
     * it and the nodes that share a rule with it lit; with no selection, or one the layout no longer holds, nothing is dimmed.
     */
    isTopologyDimmed(id: string): boolean {
      const visible = litIds(this.topologyLayout, this.topologySelectedId);
      return visible !== null && !visible.has(id);
    },

    /** The text colour of a map box's primary text: full while lit, quieter but readable (slate-400) when a selection dims the box. */
    topologyTextClass(id: string, tone: 'strong' | 'normal'): string {
      if (this.isTopologyDimmed(id)) return 'text-slate-400';
      return tone === 'strong' ? 'text-fg' : 'text-slate-200';
    },

    /** The border colour of a site or connection frame: quieter when a selection dims it, stronger when it is related to the selection. */
    topologyFrameClass(id: string): string {
      if (this.isTopologyDimmed(id)) return 'border-slate-800';
      return litIds(this.topologyLayout, this.topologySelectedId) ? 'border-slate-500' : 'border-slate-700';
    },

    /** The border of an endpoint or chip box: the selected one stands out, an unrelated one is quieter, a related one stronger. */
    topologyBoxClass(id: string): string {
      if (this.topologySelectedId === id) return 'border-fg ring-1 ring-fg';
      if (this.isTopologyDimmed(id)) return 'border-slate-800 hover:border-slate-500';
      return litIds(this.topologyLayout, this.topologySelectedId) ? 'border-slate-500' : 'border-slate-700 hover:border-slate-500';
    },

    /**
     * 0 for the one map element that is a tab stop, -1 for all others (roving tabindex): the element that last had the
     * focus while it is still in the layout, else the selected element, else the first chip.
     */
    topologyTabIndex(id: string): number {
      const layout = this.topologyLayout;
      if (!tabStopCache || tabStopCache.layout !== layout || tabStopCache.focusId !== this.topologyFocusId || tabStopCache.selectedId !== this.topologySelectedId) {
        const inLayout = (candidate: string) => candidate !== '' && (layout.rules.some(c => c.id === candidate) || topologyNode(layout, candidate) !== null);
        const stop = [this.topologyFocusId, this.topologySelectedId].find(inLayout) ?? layout.rules[0]?.id ?? '';
        tabStopCache = { layout, focusId: this.topologyFocusId, selectedId: this.topologySelectedId, id: stop };
      }
      return tabStopCache.id === id ? 0 : -1;
    },

    /** Changes the zoom by `step` (steps of 0.25), kept within 50% to 150%. */
    zoomTopology(step: number): void {
      this.topologyZoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round((this.topologyZoom + step) * 100) / 100));
    },

    resetTopologyZoom(): void {
      this.topologyZoom = 1;
    },

    get topologyCanZoomOut(): boolean { return this.topologyZoom > ZOOM_MIN; },
    get topologyCanZoomIn(): boolean { return this.topologyZoom < ZOOM_MAX; },

    get topologyZoomLabel(): string {
      return Math.round(this.topologyZoom * 100) + '%';
    },

    /** The box that takes the scaled size of the map, so the viewport scrolls over what is seen. */
    get topologySizerStyle(): Record<string, string> {
      const { width, height } = this.topologyLayout;
      return { width: px(width * this.topologyZoom), height: px(height * this.topologyZoom) };
    },

    /** The map itself at its unscaled size, scaled from its top left corner. */
    get topologyCanvasStyle(): Record<string, string> {
      const { width, height } = this.topologyLayout;
      return { width: px(width), height: px(height), transform: `scale(${this.topologyZoom})` };
    },

    /** Position and size of a layout element inside the canvas. */
    topologyBoxStyle(box: TopologyBox): Record<string, string> {
      return { left: px(box.x), top: px(box.y), width: px(box.width), height: px(box.height) };
    },

    /**
     * Escape clears the selection. An arrow key on a map element moves the focus to its neighbour (up and down along
     * a column, left and right between a rule and its two endpoints); with no neighbour, or with Alt, Ctrl, Meta or
     * Shift held (browser and screen reader shortcuts), the key is left alone.
     */
    onTopologyKey(event: KeyboardEvent): void {
      if (event.key === 'Escape') {
        this.clearTopologySelection();
        return;
      }
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const id = layoutIdOf(event.target);
      if (id === null) return;
      const next = topologyNeighbour(this.topologyLayout, id, event.key);
      if (!next) return;
      event.preventDefault();
      document.getElementById(this.topologyDomId(next))?.focus();
    },

    /** Remembers which map element has the focus, for the roving tab stop. */
    onTopologyFocus(event: FocusEvent): void {
      const id = layoutIdOf(event.target);
      if (id !== null) this.topologyFocusId = id;
    },

    /**
     * Draws the lines into the `<svg>` (Alpine templates do not render inside SVG). Called from an `x-effect`: it reads
     * the layout, the selection and each rule's state synchronously, so the lines are redrawn when any of them changes.
     */
    drawTopology(): void {
      const svg = this.$refs.topologyEdges;
      if (!svg) return;
      const layout = this.topologyLayout;
      const selected = this.topologySelectedRule;
      drawTopologyEdges(svg, layout, ruleId => {
        const rule = layout.rules.find(chip => chip.rule.id === ruleId)!.rule;
        return {
          selected: selected !== null && selected.rule.id === ruleId,
          dimmed: this.isTopologyDimmed('rule:' + ruleId),
          disabled: !rule.enabled,
          failing: this.ruleStateOf(rule).priority === 0,
        };
      }, ruleId => this.selectTopology('rule:' + ruleId));
    },

    /** The heading of the map, for example "12 rules between 4 Jira projects and 5 Freshworks targets". */
    get topologySummary(): string {
      const { rules, endpoints } = this.topologyLayout;
      const jira = endpoints.filter(e => e.side === 'jira').length;
      return `${plural(rules.length, 'rule')} between ${plural(jira, 'Jira project')} and ${plural(endpoints.length - jira, 'Freshworks target')}`;
    },

    /** "3 rules", the number of rules that hang on a node. */
    topologyRuleCount(ruleIds: string[]): string {
      return plural(ruleIds.length, 'rule');
    },

    /** "4 pairs": the synced pairs of a rule, the same count the list row shows. */
    topologyPairsText(rule: IntegrationRule): string {
      return plural(this.ruleSummaryOf(rule.id).links, 'pair');
    },

    /** "2 rules depend on this connection": how many rules the selected node carries. */
    get topologyNodeSummary(): string {
      const node = this.topologySelectedNode;
      if (!node) return '';
      const count = node.ruleIds.length;
      const kind = node.kind === 'endpoint' ? (node.side === 'jira' ? 'project' : 'target') : node.kind;
      return `${plural(count, 'rule')} ${count === 1 ? 'depends' : 'depend'} on this ${kind}.`;
    },

    /** The accessible name of a chip. */
    topologyChipLabel(chip: TopologyRule): string {
      const rule = chip.rule;
      return `Rule ${rule.name || 'Unnamed integration'}: ${this.directionLabel(rule.direction)}, ${this.topologyPairsText(rule)}, ${this.ruleStateOf(rule).label}`;
    },

    /** The kind of a site, connection or endpoint in words: "Jira site", "Freshworks connection", "Jira project", "Freshworks target". */
    topologyKindLabel(kind: TopologyNode['kind'], side: TopologySide): string {
      return `${sideName(side)} ${kind === 'endpoint' ? (side === 'jira' ? 'project' : 'target') : kind}`;
    },

    /** The words of a connection box's issue ('' for none). */
    topologyIssueText(issue: TopologyIssue): string {
      return ISSUE_TEXT[issue];
    },

    /**
     * The accessible name of a site, connection or endpoint button: its side and kind, its name, for an endpoint whose
     * connection and site it belongs to, its issue and how many rules depend on it.
     */
    topologyNodeLabel(kind: TopologyNode['kind'], node: { side: TopologySide; label: string; ruleIds: string[]; issue?: TopologyIssue; connectionLabel?: string; siteLabel?: string }): string {
      const issue = node.issue ? ', ' + ISSUE_TEXT[node.issue] : '';
      return `${this.topologyKindLabel(kind, node.side)} ${node.label}${ownerOf(node)}${issue}, ${plural(node.ruleIds.length, 'rule')}`;
    },

    /** The chips of the rules that depend on the selected node, in chip order. */
    get topologyDependentRules(): TopologyRule[] {
      const node = this.topologySelectedNode;
      return node ? this.topologyLayout.rules.filter(chip => node.ruleIds.includes(chip.rule.id)) : [];
    },

    /** What the selected node is, for the details panel: "Jira project SD in Jira Prod (acme.atlassian.net)". */
    get topologySelectedNodeTitle(): string {
      const node = this.topologySelectedNode;
      return node ? `${this.topologyKindLabel(node.kind, node.side)} ${node.label}${ownerOf(node)}` : '';
    },

    /** What a screen reader is told when the selection changes ("Rule Alpha selected"); '' for no selection. */
    get topologySelectionStatus(): string {
      const chip = this.topologySelectedRule;
      if (chip) return `Rule ${chip.rule.name || 'Unnamed integration'} selected`;
      return this.topologySelectedNode ? `${this.topologySelectedNodeTitle} selected` : '';
    },

    /** The selected rule in words for the details panel; null when no rule is selected. */
    get topologyRuleDetails(): TopologyRuleDetails | null {
      const chip = this.topologySelectedRule;
      if (!chip) return null;
      const layout = this.topologyLayout;
      const rule = chip.rule;
      const side = (endpointId: string): TopologySideDetails => {
        const endpoint = layout.endpoints.find(e => e.id === endpointId)!;
        const connection = layout.connections.find(c => c.id === endpoint.connectionNodeId)!;
        const site = layout.sites.find(s => s.id === endpoint.siteId)!;
        const reason = connection.issue === 'unreadable' ? this.connectionById(connection.connectionId)?.error ?? '' : '';
        const issue = ISSUE_TEXT[connection.issue];
        return { site: site.label, connection: connection.label, target: endpoint.label, problem: issue && reason ? `${issue}: ${reason}` : issue };
      };
      return {
        rule, state: this.ruleStateOf(rule), direction: this.directionLabel(rule.direction), pairs: this.ruleSummaryOf(rule.id).links,
        issueType: rule.jiraIssueType || 'Task', jira: side(chip.jiraEndpointId), fresh: side(chip.freshEndpointId),
      };
    },

    /** The text alternative of the map: one row per rule, in chip order. */
    get topologyRows(): TopologyRow[] {
      const layout = this.topologyLayout;
      const sites = new Map(layout.sites.map(s => [s.id, s]));
      const connections = new Map(layout.connections.map(c => [c.id, c]));
      const endpoints = new Map(layout.endpoints.map(e => [e.id, e]));
      const side = (endpointId: string): string => {
        const endpoint = endpoints.get(endpointId)!;
        return `${sites.get(endpoint.siteId)!.label} / ${connections.get(endpoint.connectionNodeId)!.label} / ${endpoint.label}`;
      };
      return layout.rules.map(chip => ({
        id: chip.rule.id, name: chip.rule.name || 'Unnamed integration', direction: this.directionLabel(chip.rule.direction),
        jira: side(chip.jiraEndpointId), fresh: side(chip.freshEndpointId),
        pairs: this.ruleSummaryOf(chip.rule.id).links, state: this.ruleStateOf(chip.rule).label,
      }));
    },
  } satisfies ThisType<App>;
}
