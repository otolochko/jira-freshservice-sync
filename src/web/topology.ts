// The topology map of the Sync rules tab: Jira sites, connections and projects on the left, Freshworks sites,
// connections and groups or departments on the right, and one chip with two lines per sync rule in between.
// This module is the model, the layout and the drawing of the lines. It makes no request and keeps no state: the
// dashboard part (parts/topology.ts) passes it the rules and connections the Sync rules tab has already loaded.
import type { IntegrationRule, PublicConnection } from './dto.js';

export type TopologySide = 'jira' | 'fresh';

/**
 * Why a connection box is not an ordinary readable connection: `unreadable` (its stored configuration cannot be
 * read), `unassigned` (the rule names no connection on this side) or `missing` (the rule names a connection that is
 * not in the loaded list). '' for a readable connection.
 */
export type TopologyIssue = '' | 'unreadable' | 'unassigned' | 'missing';

/** A rectangle of the map, in unscaled CSS pixels from the top left corner of the canvas. */
export interface TopologyBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** One remote site: every connection to it is drawn inside this frame. */
export interface TopologySite extends TopologyBox {
  /** `site:<side>:<site key>`; the key of a site that cannot be told is `?<connection id>`, `unassigned` for none. */
  id: string;
  side: TopologySide;
  /** The host of the site, `Site unknown` for an unreadable or missing connection, `Not assigned` for none. */
  label: string;
  /** Connections of the loaded list drawn in this frame; above 1 the frame says so in words. */
  connectionCount: number;
  /** Ids of the rules (as passed in) that use a connection of this site, in chip order. */
  ruleIds: string[];
}

/** One connection inside its site frame. */
export interface TopologyConnection extends TopologyBox {
  /** `conn:<side>:<connection id>`, `conn:<side>:unassigned` for rules without a connection on this side. */
  id: string;
  siteId: string;
  side: TopologySide;
  /** null for `unassigned`. */
  connectionId: string | null;
  /** The connection's name; `No Jira connection` / `No Freshworks connection` when unassigned, `Unknown connection` when missing. */
  label: string;
  issue: TopologyIssue;
  ruleIds: string[];
}

/** A Jira project or a Freshworks workspace/group/department/company/product target inside its connection. */
export interface TopologyEndpoint extends TopologyBox {
  /** `end:jira:<connection id or unassigned>:<PROJECT KEY>` or `end:fresh:<connection id or unassigned>:<workspace>:<group>:<department>:<company>:<product>` (an id or `-` each). */
  id: string;
  connectionNodeId: string;
  siteId: string;
  side: TopologySide;
  /** The project key, or `freshTargetLabel(rule)`. */
  label: string;
  /** The label of its connection box, so the box and its accessible name say whose it is. */
  connectionLabel: string;
  /** The label of its site frame. */
  siteLabel: string;
  ruleIds: string[];
}

/** One sync rule: the chip in the middle column. */
export interface TopologyRule extends TopologyBox {
  /** `rule:<rule id>`. */
  id: string;
  rule: IntegrationRule;
  jiraEndpointId: string;
  freshEndpointId: string;
}

/** One of the two lines of a rule: from its Jira endpoint to its chip (`jira`) or from its chip to its Freshworks endpoint (`fresh`). */
export interface TopologyEdge {
  /** The rule id (not the chip id). */
  ruleId: string;
  side: TopologySide;
  /**
   * SVG path data of the line, drawn left to right; horizontal at both ends. At its chip end the line has a straight
   * horizontal stub of `TOPOLOGY_METRICS.arrow` px, so the arrowhead always lies on a straight piece.
   */
  d: string;
  /**
   * SVG path data of the arrowhead (a closed triangle) that shows the rule's direction on this line; [] to 1 item.
   * Arrowheads sit only at the chip, the one end no other line shares: a rule reads `→ chip →`, `← chip ←` or
   * `← chip →`. At the chip's own edge the tip touches the chip; the others sit just outside it.
   */
  arrows: string[];
}

export interface TopologyLayout {
  width: number;
  height: number;
  sites: TopologySite[];
  connections: TopologyConnection[];
  endpoints: TopologyEndpoint[];
  rules: TopologyRule[];
  edges: TopologyEdge[];
}

/** A site, connection or endpoint as the selection and the keyboard see it. */
export interface TopologyNode {
  id: string;
  kind: 'site' | 'connection' | 'endpoint';
  side: TopologySide;
  label: string;
  ruleIds: string[];
  /** Only for an endpoint: the labels of its connection box and site frame. */
  connectionLabel?: string;
  siteLabel?: string;
}

/** How the lines of one rule are drawn (each flag is one CSS class on the rule's `<g>`). */
export interface TopologyEdgeLook {
  selected: boolean;
  dimmed: boolean;
  /** A disabled rule: dashed. */
  disabled: boolean;
  /** A rule whose state needs attention: the critical colour. The chip says the state in words. */
  failing: boolean;
}

/** Sizes of the layout in CSS pixels (multiples of 4). */
export const TOPOLOGY_METRICS = {
  padding: 16,
  nodeColumnWidth: 224,
  chipWidth: 272,
  columnGap: 96,
  inset: 8,
  siteHeader: 32,
  connectionHeader: 28,
  endpointHeight: 44,
  endpointGap: 8,
  connectionGap: 8,
  siteGap: 16,
  chipHeight: 56,
  chipGap: 12,
  arrow: 8,
} as const;

/** CSS classes of the drawn lines (public/tailwind.input.css). */
export const TOPOLOGY_EDGE_CLASSES = {
  group: 'topology-edge',
  line: 'topology-edge-line',
  arrow: 'topology-edge-arrow',
  hit: 'topology-edge-hit',
  selected: 'is-selected',
  dimmed: 'is-dimmed',
  disabled: 'is-disabled',
  failing: 'is-failing',
} as const;

/**
 * Which remote site a connection points at, for grouping only. `key` must equal `connectionSiteKey()` of
 * src/db/database.ts for the same configuration (a parity test compares them); '' when the connection cannot be read
 * or names no host. `label` is the host as shown: no scheme, no trailing slash.
 */
export function connectionSite(connection: PublicConnection): { key: string; label: string } {
  const none = { key: '', label: '' };
  const config = connection.config;
  if (connection.unreadable || !config) return none;
  const host = ((connection.type === 'jira' ? config.baseUrl : config.domain) ?? '').trim().toLowerCase();
  if (!host) return none;
  const label = host.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (connection.type === 'jira') return { key: host.replace(/\/+$/, ''), label };
  return { key: `${host}\n${config.platform}`, label };
}

/** A stored workspace, group, department, company or product id counts as present only when it is a positive number. */
const hasId = (id: number | null | undefined): id is number => typeof id === 'number' && Number.isFinite(id) && id !== 0;

/**
 * The Freshworks target of a rule in words, from the ids the rule stores (the map makes no provider call, so it has
 * no names): `Group 12`, `Department 5`, `Workspace 3 · Group 12`, `Company 8 · Product 3`, or `No group or department`.
 */
export function freshTargetLabel(rule: IntegrationRule): string {
  const parts: string[] = [];
  if (hasId(rule.freshWorkspaceId)) parts.push(`Workspace ${rule.freshWorkspaceId}`);
  if (hasId(rule.freshGroupId)) parts.push(`Group ${rule.freshGroupId}`);
  if (hasId(rule.freshDepartmentId)) parts.push(`Department ${rule.freshDepartmentId}`);
  if (hasId(rule.freshCompanyId)) parts.push(`Company ${rule.freshCompanyId}`);
  if (hasId(rule.freshProductId)) parts.push(`Product ${rule.freshProductId}`);
  return parts.length ? parts.join(' · ') : 'No group or department';
}

const SITE_UNKNOWN = 'Site unknown';
/** The site label of a rule side that names no connection. */
export const NOT_ASSIGNED = 'Not assigned';

/** Working tree of the build: one remote site, connection or endpoint with the rules that hang on it. */
interface SiteDraft { id: string; label: string; rank: number; connections: ConnectionDraft[]; ruleIds: string[]; sum: number }
interface ConnectionDraft { id: string; siteId: string; connectionId: string | null; label: string; issue: TopologyIssue; endpoints: EndpointDraft[]; ruleIds: string[]; sum: number }
interface EndpointDraft { id: string; connectionNodeId: string; siteId: string; label: string; ruleIds: string[]; sum: number }

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** Human order of labels: case-insensitive, digits as numbers (`Group 5` before `Group 12`). */
const collate = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
/** Numbers ascending, an absent one (null) after every present one. */
const byNumber = (a: number | null, b: number | null) => (a === b ? 0 : a === null ? 1 : b === null ? -1 : a - b);
const mean = (node: { ruleIds: string[]; sum: number }) => node.sum / node.ruleIds.length;
const byLabel = (a: { label: string; id: string }, b: { label: string; id: string }) => collate(a.label, b.label) || compare(a.id, b.id);

/** Where one side of a rule hangs: the three drafts it belongs to, created on first use. */
class SideDrafts {
  readonly sites = new Map<string, SiteDraft>();
  private readonly connections = new Map<string, ConnectionDraft>();
  private readonly endpoints = new Map<string, EndpointDraft>();

  constructor(private readonly side: TopologySide, private readonly byId: Map<string, PublicConnection>) {}

  /** The endpoint of `rule` on this side; `target` is the project key or the Freshworks ids part of the endpoint id. */
  endpoint(connectionId: string | null | undefined, target: string, label: string): EndpointDraft {
    const { side } = this;
    let connection: ConnectionDraft;
    const nodeId = `conn:${side}:${connectionId || 'unassigned'}`;
    const existing = this.connections.get(nodeId);
    if (existing) connection = existing;
    else {
      let siteId = `site:${side}:unassigned`;
      let siteLabel = NOT_ASSIGNED;
      let rank = 2;
      let label = side === 'jira' ? 'No Jira connection' : 'No Freshworks connection';
      let issue: TopologyIssue = 'unassigned';
      if (connectionId) {
        const found = this.byId.get(connectionId);
        const site = found && found.type === side ? connectionSite(found) : { key: '', label: '' };
        siteId = site.key ? `site:${side}:${site.key}` : `site:${side}:?${connectionId}`;
        siteLabel = site.key ? site.label : SITE_UNKNOWN;
        rank = site.key ? 0 : 1;
        if (!found || found.type !== side) { label = 'Unknown connection'; issue = 'missing'; }
        else { label = found.name; issue = found.unreadable ? 'unreadable' : ''; }
      }
      let site = this.sites.get(siteId);
      if (!site) this.sites.set(siteId, site = { id: siteId, label: siteLabel, rank, connections: [], ruleIds: [], sum: 0 });
      connection = { id: nodeId, siteId, connectionId: connectionId || null, label, issue, endpoints: [], ruleIds: [], sum: 0 };
      site.connections.push(connection);
      this.connections.set(nodeId, connection);
    }
    const id = `end:${side}:${connectionId || 'unassigned'}:${target}`;
    let endpoint = this.endpoints.get(id);
    if (!endpoint) {
      endpoint = { id, connectionNodeId: connection.id, siteId: connection.siteId, label, ruleIds: [], sum: 0 };
      connection.endpoints.push(endpoint);
      this.endpoints.set(id, endpoint);
    }
    return endpoint;
  }

  /** The drafts above `endpoint`. */
  chain(endpoint: EndpointDraft) {
    return { site: this.sites.get(endpoint.siteId)!, connection: this.connections.get(endpoint.connectionNodeId)!, endpoint };
  }

  /** Orders sites, connections and endpoints with `siteOrder` for sites and `inner` for the two levels below. */
  sort(site: (a: SiteDraft, b: SiteDraft) => number, inner: (a: { label: string; id: string; ruleIds: string[]; sum: number }, b: { label: string; id: string; ruleIds: string[]; sum: number }) => number): SiteDraft[] {
    const sites = [...this.sites.values()].sort(site);
    for (const s of sites) {
      s.connections.sort(inner);
      for (const c of s.connections) c.endpoints.sort(inner);
    }
    return sites;
  }
}

/**
 * Lays one node column out top to bottom; `wish` is the vertical centre an endpoint would like. An endpoint sits at its
 * wish, but never above its floor (the boxes above it, stacked with their gaps) and never below its ceiling (the
 * lowest place from which everything after it still stacks compactly above `bottomLimit`, the bottom of the last chip),
 * so frames that interleave in chip order do not push the column past the chips. The floor wins over the ceiling: a
 * column too tall for the chips simply grows.
 */
function layoutColumn(sites: SiteDraft[], side: TopologySide, x: number, wish: (endpoint: EndpointDraft) => number, bottomLimit: number) {
  const m = TOPOLOGY_METRICS;
  const outSites: TopologySite[] = [];
  const outConnections: TopologyConnection[] = [];
  const outEndpoints: TopologyEndpoint[] = [];
  /** The distance from the bottom of the endpoint above to the top of this one. */
  const stepOf = (firstInConnection: boolean, firstInSite: boolean) => {
    if (firstInSite) return 2 * m.inset + m.siteGap + m.siteHeader + m.connectionHeader;
    if (firstInConnection) return m.inset + m.connectionGap + m.connectionHeader;
    return m.endpointGap;
  };
  const floorOf = (below: number | null, firstInConnection: boolean, firstInSite: boolean) =>
    below === null ? m.padding + m.siteHeader + m.connectionHeader : below + stepOf(firstInConnection, firstInSite);
  // The ceilings, from the last endpoint up: the last one keeps room for the closing insets of its connection and site.
  const steps: Array<[boolean, boolean]> = [];
  for (const site of sites) site.connections.forEach((connection, ci) => connection.endpoints.forEach((_endpoint, ei) => steps.push([ei === 0, ei === 0 && ci === 0])));
  const ceilings: number[] = [];
  let ceiling = bottomLimit - 2 * m.inset - m.endpointHeight;
  for (let i = steps.length - 1; i >= 0; i--) {
    ceilings[i] = ceiling;
    ceiling -= stepOf(...steps[i]) + m.endpointHeight;
  }
  let below: number | null = null;
  let index = 0;
  for (const site of sites) {
    const siteBoxes: TopologyConnection[] = [];
    site.connections.forEach((connection, ci) => {
      const endpoints: TopologyEndpoint[] = [];
      connection.endpoints.forEach((endpoint, ei) => {
        const wished = Math.round(wish(endpoint) - m.endpointHeight / 2);
        const y = Math.max(Math.min(wished, ceilings[index++]), floorOf(below, ei === 0, ei === 0 && ci === 0));
        below = y + m.endpointHeight;
        endpoints.push({
          id: endpoint.id, connectionNodeId: connection.id, siteId: site.id, side, label: endpoint.label, connectionLabel: connection.label, siteLabel: site.label, ruleIds: endpoint.ruleIds,
          x: x + 2 * m.inset, y, width: m.nodeColumnWidth - 4 * m.inset, height: m.endpointHeight,
        });
      });
      const top = endpoints[0].y - m.connectionHeader;
      siteBoxes.push({
        id: connection.id, siteId: site.id, side, connectionId: connection.connectionId, label: connection.label, issue: connection.issue, ruleIds: connection.ruleIds,
        x: x + m.inset, y: top, width: m.nodeColumnWidth - 2 * m.inset, height: below! + m.inset - top,
      });
      outEndpoints.push(...endpoints);
    });
    const top = siteBoxes[0].y - m.siteHeader;
    outSites.push({
      id: site.id, side, label: site.label, connectionCount: siteBoxes.length, ruleIds: site.ruleIds,
      x, y: top, width: m.nodeColumnWidth, height: below! + 2 * m.inset - top,
    });
    outConnections.push(...siteBoxes);
  }
  return { sites: outSites, connections: outConnections, endpoints: outEndpoints };
}

export const num = (n: number) => String(Math.round(n * 10) / 10);

/** Cubic Bezier (the `C` part only, no `M`) from (x1, y1) to (x2, y2) with horizontal tangents at both ends. */
export function curve(x1: number, y1: number, x2: number, y2: number): string {
  const h = (x2 - x1) / 2;
  return `C ${num(x1 + h)} ${num(y1)}, ${num(x2 - h)} ${num(y2)}, ${num(x2)} ${num(y2)}`;
}

/** A closed triangle whose tip is exactly (x, y), pointing right or left. */
export function arrowhead(x: number, y: number, pointsRight: boolean): string {
  const a = TOPOLOGY_METRICS.arrow;
  const back = pointsRight ? x - a : x + a;
  return `M ${num(x)} ${num(y)} L ${num(back)} ${num(y - a / 2)} L ${num(back)} ${num(y + a / 2)} Z`;
}

/**
 * Lays out `rules` (already filtered, any order) over `connections` (the loaded list). Deterministic: the same input
 * in any order gives the same layout. No rule is dropped: one without a connection on a side hangs on that side's
 * `unassigned` connection box, one whose connection is not in the list on a `missing` box.
 */
export function buildTopology(rules: IntegrationRule[], connections: PublicConnection[]): TopologyLayout {
  const m = TOPOLOGY_METRICS;
  const byId = new Map(connections.map((c) => [c.id, c]));
  const jira = new SideDrafts('jira', byId);
  const fresh = new SideDrafts('fresh', byId);

  const placed = rules.map((rule) => {
    const key = (rule.jiraProjectKey ?? '').trim().toUpperCase();
    const target = [rule.freshWorkspaceId, rule.freshGroupId, rule.freshDepartmentId, rule.freshCompanyId, rule.freshProductId].map((id) => (hasId(id) ? id : '-')).join(':');
    return {
      rule,
      jira: jira.endpoint(rule.jiraConnectionId, key, key || 'No project'),
      fresh: fresh.endpoint(rule.freshConnectionId, target, freshTargetLabel(rule)),
    };
  });

  const siteOrder = (a: SiteDraft, b: SiteDraft) => a.rank - b.rank || byLabel(a, b);
  const jiraSites = jira.sort(siteOrder, byLabel);
  const jiraIndex = new Map<string, number>();
  for (const s of jiraSites) for (const c of s.connections) for (const e of c.endpoints) jiraIndex.set(e.id, jiraIndex.size);

  // Chips inside one Jira endpoint: by Freshworks connection (unassigned last), then workspace, group, department, company and product as numbers.
  const freshOrder = (p: (typeof placed)[number]) => {
    const { site, connection } = fresh.chain(p.fresh);
    return { unassigned: connection.connectionId === null, site: site.label, connection };
  };
  const ordinal = (id: number | null | undefined) => (hasId(id) ? id : null);
  placed.sort((a, b) => {
    const fa = freshOrder(a);
    const fb = freshOrder(b);
    return jiraIndex.get(a.jira.id)! - jiraIndex.get(b.jira.id)! || Number(fa.unassigned) - Number(fb.unassigned) || collate(fa.site, fb.site)
      || collate(fa.connection.label, fb.connection.label) || compare(fa.connection.id, fb.connection.id)
      || byNumber(ordinal(a.rule.freshWorkspaceId), ordinal(b.rule.freshWorkspaceId))
      || byNumber(ordinal(a.rule.freshGroupId), ordinal(b.rule.freshGroupId)) || byNumber(ordinal(a.rule.freshDepartmentId), ordinal(b.rule.freshDepartmentId))
      || byNumber(ordinal(a.rule.freshCompanyId), ordinal(b.rule.freshCompanyId)) || byNumber(ordinal(a.rule.freshProductId), ordinal(b.rule.freshProductId))
      || collate(a.rule.name, b.rule.name) || compare(a.rule.id, b.rule.id);
  });

  placed.forEach(({ rule, jira: je, fresh: fe }, index) => {
    for (const [side, endpoint] of [[jira, je], [fresh, fe]] as const) {
      const { site, connection } = side.chain(endpoint);
      for (const node of [site, connection, endpoint]) { node.ruleIds.push(rule.id); node.sum += index; }
    }
  });

  const byMean = (a: { label: string; id: string; ruleIds: string[]; sum: number }, b: { label: string; id: string; ruleIds: string[]; sum: number }) => mean(a) - mean(b) || byLabel(a, b);
  const freshSites = fresh.sort(byMean, byMean);

  const chipX = m.padding + m.nodeColumnWidth + m.columnGap;
  const freshX = chipX + m.chipWidth + m.columnGap;
  const chipCentre = (index: number) => m.padding + index * (m.chipHeight + m.chipGap) + m.chipHeight / 2;
  const indexOf = new Map(placed.map((p, i) => [p.rule.id, i]));
  const wish = (endpoint: EndpointDraft) => endpoint.ruleIds.reduce((sum, id) => sum + chipCentre(indexOf.get(id)!), 0) / endpoint.ruleIds.length;

  const chipsBottom = m.padding + placed.length * (m.chipHeight + m.chipGap) - m.chipGap;
  const left = layoutColumn(jiraSites, 'jira', m.padding, wish, chipsBottom);
  const right = layoutColumn(freshSites, 'fresh', freshX, wish, chipsBottom);
  const endpoints = [...left.endpoints, ...right.endpoints];
  const endpointById = new Map(endpoints.map((e) => [e.id, e]));

  const chips: TopologyRule[] = placed.map((p, i) => ({
    id: `rule:${p.rule.id}`, rule: p.rule, jiraEndpointId: p.jira.id, freshEndpointId: p.fresh.id,
    x: chipX, y: m.padding + i * (m.chipHeight + m.chipGap), width: m.chipWidth, height: m.chipHeight,
  }));

  const edges: TopologyEdge[] = [];
  for (const chip of chips) {
    const from = endpointById.get(chip.jiraEndpointId)!;
    const to = endpointById.get(chip.freshEndpointId)!;
    const direction = chip.rule.direction;
    const chipY = chip.y + chip.height / 2;
    const jiraStart = { x: from.x + from.width, y: from.y + from.height / 2 };
    const freshEnd = { x: to.x, y: to.y + to.height / 2 };
    const jiraArrows: string[] = [];
    const freshArrows: string[] = [];
    const chipRight = chip.x + chip.width;
    if (direction === 'JIRA_TO_FRESH') { jiraArrows.push(arrowhead(chip.x, chipY, true)); freshArrows.push(arrowhead(chipRight + m.arrow, chipY, true)); }
    else if (direction === 'FRESH_TO_JIRA') { jiraArrows.push(arrowhead(chip.x - m.arrow, chipY, false)); freshArrows.push(arrowhead(chipRight, chipY, false)); }
    else if (direction === 'BIDIRECTIONAL') { jiraArrows.push(arrowhead(chip.x - m.arrow, chipY, false)); freshArrows.push(arrowhead(chipRight + m.arrow, chipY, true)); }
    edges.push({ ruleId: chip.rule.id, side: 'jira', d: `M ${num(jiraStart.x)} ${num(jiraStart.y)} ${curve(jiraStart.x, jiraStart.y, chip.x - m.arrow, chipY)} H ${num(chip.x)}`, arrows: jiraArrows });
    edges.push({ ruleId: chip.rule.id, side: 'fresh', d: `M ${num(chip.x + chip.width)} ${num(chipY)} H ${num(chip.x + chip.width + m.arrow)} ${curve(chip.x + chip.width + m.arrow, chipY, freshEnd.x, freshEnd.y)}`, arrows: freshArrows });
  }

  const sites = [...left.sites, ...right.sites];
  const bottoms = [...sites, ...chips].map((b) => b.y + b.height);
  return {
    width: freshX + m.nodeColumnWidth + m.padding,
    height: bottoms.length ? Math.max(...bottoms) + m.padding : 2 * m.padding,
    sites, connections: [...left.connections, ...right.connections], endpoints, rules: chips, edges,
  };
}

/** The site, connection or endpoint with this id; null for a chip id or an id the layout does not hold. */
export function topologyNode(layout: TopologyLayout, id: string): TopologyNode | null {
  const kinds = [['site', layout.sites], ['connection', layout.connections], ['endpoint', layout.endpoints]] as const;
  for (const [kind, nodes] of kinds) {
    const node = nodes.find((n) => n.id === id);
    if (node) {
      const named = { id: node.id, kind, side: node.side, label: node.label, ruleIds: node.ruleIds };
      return 'connectionLabel' in node ? { ...named, connectionLabel: node.connectionLabel, siteLabel: node.siteLabel } : named;
    }
  }
  return null;
}

/** The ids of one node column in reading order: site, its connections, each followed by its endpoints. */
function columnOrder(layout: TopologyLayout, side: TopologySide): string[] {
  const order: string[] = [];
  for (const site of layout.sites) {
    if (site.side !== side) continue;
    order.push(site.id);
    for (const connection of layout.connections) {
      if (connection.siteId !== site.id) continue;
      order.push(connection.id);
      for (const endpoint of layout.endpoints) if (endpoint.connectionNodeId === connection.id) order.push(endpoint.id);
    }
  }
  return order;
}

/**
 * The element an arrow key moves the focus to from element `id` (a site, connection, endpoint or chip id), null when
 * there is none. Up and Down walk the elements of the same column in reading order (top to bottom; in a node column:
 * site, its connections, each followed by its endpoints). Right from a Jira element and Left from a Freshworks element
 * go to its first rule chip; Left and Right from a chip go to its Jira and Freshworks endpoint.
 */
export function topologyNeighbour(layout: TopologyLayout, id: string, key: string): string | null {
  if (key !== 'ArrowUp' && key !== 'ArrowDown' && key !== 'ArrowLeft' && key !== 'ArrowRight') return null;
  const chip = layout.rules.find((r) => r.id === id);
  const node = chip ? null : topologyNode(layout, id);
  if (!chip && !node) return null;
  if (key === 'ArrowUp' || key === 'ArrowDown') {
    const column = chip ? layout.rules.map((r) => r.id) : columnOrder(layout, node!.side);
    const next = column.indexOf(id) + (key === 'ArrowUp' ? -1 : 1);
    return column[next] ?? null;
  }
  if (chip) return key === 'ArrowLeft' ? chip.jiraEndpointId : chip.freshEndpointId;
  if (key !== (node!.side === 'jira' ? 'ArrowRight' : 'ArrowLeft') || !node!.ruleIds.length) return null;
  return `rule:${node!.ruleIds[0]}`;
}

/**
 * Draws the lines of `layout` into `svg`, replacing what it held: one `<g>` per rule (`data-rule-id`) with its two
 * lines, their arrowheads and a wide transparent hit line each; a click on a hit line calls `onSelect(ruleId)`.
 * Built with `createElementNS` because Alpine templates do not render inside `<svg>`; classes only, no style
 * attribute (the Content Security Policy blocks them). The lines are `aria-hidden`: the chips carry the same
 * information as buttons.
 */
export function drawTopologyEdges(svg: SVGSVGElement, layout: TopologyLayout, look: (ruleId: string) => TopologyEdgeLook, onSelect: (ruleId: string) => void): void {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const C = TOPOLOGY_EDGE_CLASSES;
  const path = (parent: Element, attrs: Record<string, string>) => {
    const el = document.createElementNS(SVG_NS, 'path');
    for (const name of Object.keys(attrs)) el.setAttribute(name, attrs[name]);
    parent.appendChild(el);
    return el;
  };
  const edgesByRule = new Map<string, TopologyEdge[]>();
  for (const edge of layout.edges) {
    const list = edgesByRule.get(edge.ruleId);
    if (list) list.push(edge);
    else edgesByRule.set(edge.ruleId, [edge]);
  }
  const normal: Element[] = [];
  const selected: Element[] = [];
  for (const chip of layout.rules) {
    const ruleId = chip.rule.id;
    const flags = look(ruleId);
    const classes = [C.group, flags.selected && C.selected, flags.dimmed && C.dimmed, flags.disabled && C.disabled, flags.failing && C.failing].filter(Boolean).join(' ');
    const group = document.createElementNS(SVG_NS, 'g');
    group.setAttribute('class', classes);
    group.setAttribute('data-rule-id', ruleId);
    for (const edge of edgesByRule.get(ruleId) ?? []) {
      path(group, { class: C.line, d: edge.d, fill: 'none' });
      for (const arrow of edge.arrows) path(group, { class: C.arrow, d: arrow });
      path(group, { class: C.hit, d: edge.d, fill: 'none' }).addEventListener('click', () => onSelect(ruleId));
    }
    (flags.selected ? selected : normal).push(group);
  }
  svg.replaceChildren(...normal, ...selected);
}
