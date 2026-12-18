import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import { connectionSiteKey } from '../db/database.js';
import { loadWebModule, plain } from './helpers/dashboardHarness.js';

/** The fake DOM drawTopologyEdges needs: elements that record what is done to them. */
class FakeElement {
  attrs: Record<string, string> = {};
  children: FakeElement[] = [];
  listeners: Record<string, Array<() => void>> = {};
  constructor(readonly name: string) {}
  setAttribute(key: string, value: string) { this.attrs[key] = String(value); }
  appendChild(child: FakeElement) { this.children.push(child); return child; }
  addEventListener(type: string, fn: () => void) { (this.listeners[type] ??= []).push(fn); }
  replaceChildren(...children: FakeElement[]) { this.children = children; }
}

const styled: string[] = [];
const context = vm.createContext({
  document: { createElementNS: (_ns: string, name: string) => {
    const el = new FakeElement(name);
    const set = el.setAttribute.bind(el);
    el.setAttribute = (k, v) => { if (k === 'style') styled.push(name); set(k, v); };
    return el;
  } },
});
const topo = loadWebModule('src/web/topology.ts', context);
const { connectionSite, freshTargetLabel, buildTopology, topologyNode, topologyNeighbour, drawTopologyEdges, TOPOLOGY_METRICS: M } = topo;

type Conn = Record<string, any>;
type Layout = any;

const jiraConn = (id: string, baseUrl: string, name = id): Conn => ({ id, name, type: 'jira', createdAt: '', updatedAt: '', usedBy: [], config: { baseUrl, email: 'a@b.c' } });
const freshConn = (id: string, domain: string, platform = 'freshservice', name = id): Conn => ({ id, name, type: 'fresh', createdAt: '', updatedAt: '', usedBy: [], config: { domain, platform } });
const rule = (id: string, over: Record<string, unknown> = {}): any => ({
  id, name: `Rule ${id}`, enabled: true, jiraProjectKey: 'ABC', direction: 'BIDIRECTIONAL', jiraConnectionId: 'j1', freshConnectionId: 'f1', ...over,
});
const BASE_CONNS = [jiraConn('j1', 'https://one.atlassian.net'), freshConn('f1', 'one.freshservice.com')];

const overlaps = (a: any, b: any) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
const inside = (inner: any, outer: any) => inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height;

/** Shared geometry invariants of every layout. */
function checkGeometry(layout: Layout, ruleCount: number) {
  const boxes = [...layout.sites, ...layout.connections, ...layout.endpoints, ...layout.rules];
  for (const b of boxes) {
    for (const v of [b.x, b.y, b.width, b.height]) assert.ok(Number.isInteger(v), `${b.id} integer`);
    assert.ok(b.x >= 0 && b.y >= 0 && b.x + b.width <= layout.width && b.y + b.height <= layout.height, `${b.id} inside canvas`);
  }
  const pairs = (list: any[]) => { for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) assert.ok(!overlaps(list[i], list[j]), `${list[i].id} / ${list[j].id}`); };
  pairs(layout.rules);
  for (const side of ['jira', 'fresh']) {
    pairs(layout.endpoints.filter((e: any) => e.side === side));
    pairs(layout.sites.filter((e: any) => e.side === side));
    pairs(layout.connections.filter((e: any) => e.side === side));
  }
  for (const e of layout.endpoints) {
    assert.ok(inside(e, layout.connections.find((c: any) => c.id === e.connectionNodeId)), `${e.id} in connection`);
  }
  for (const c of layout.connections) assert.ok(inside(c, layout.sites.find((s: any) => s.id === c.siteId)), `${c.id} in site`);
  assert.equal(layout.rules.length, ruleCount);
  assert.equal(layout.edges.length, ruleCount * 2);
  for (const r of layout.rules) {
    const own = layout.edges.filter((e: any) => e.ruleId === r.rule.id);
    assert.deepEqual(plain(own.map((e: any) => e.side)), ['jira', 'fresh']);
  }
}

test('connectionSite: key equals the server connectionSiteKey', () => {
  const jira = ['https://One.Atlassian.net', '  https://one.atlassian.net///  ', 'http://one.atlassian.net', 'https://one.atlassian.net/jira/'];
  for (const baseUrl of jira) {
    assert.equal(connectionSite(jiraConn('j', baseUrl)).key, connectionSiteKey('jira', { baseUrl } as never));
  }
  assert.equal(connectionSite(jiraConn('a', 'https://One.atlassian.net/')).key, connectionSite(jiraConn('b', ' https://one.atlassian.net')).key);
  assert.notEqual(connectionSite(jiraConn('a', 'http://x.net')).key, connectionSite(jiraConn('b', 'https://x.net')).key);
  for (const [domain, platform] of [['One.Freshservice.com', 'freshservice'], ['  one.freshservice.com ', 'freshservice'], ['one.example.com', 'freshdesk']]) {
    assert.equal(connectionSite(freshConn('f', domain, platform)).key, connectionSiteKey('fresh', { domain, platform } as never));
  }
  assert.notEqual(connectionSite(freshConn('a', 'x.com', 'freshdesk')).key, connectionSite(freshConn('b', 'x.com', 'freshservice')).key);
});

test('connectionSite: empty key for unreadable, no config and empty host; labels', () => {
  const unreadable = { ...jiraConn('j', 'https://x.net'), unreadable: true };
  const noConfig: Conn = { ...jiraConn('j', 'x') }; delete noConfig.config;
  for (const c of [unreadable, noConfig, jiraConn('j', '   '), freshConn('f', ''), freshConn('f', '  ')]) {
    assert.deepEqual(plain(connectionSite(c)), { key: '', label: '' });
  }
  assert.equal(connectionSite(jiraConn('j', ' HTTPS://One.Atlassian.net// ')).label, 'one.atlassian.net');
  assert.equal(connectionSite(jiraConn('j', 'http://one.atlassian.net')).label, 'one.atlassian.net');
  assert.equal(connectionSite(freshConn('f', 'One.FreshService.com')).label, 'one.freshservice.com');
});

test('freshTargetLabel: variants', () => {
  assert.equal(freshTargetLabel(rule('r', { freshGroupId: 12, freshDepartmentId: 5 })), 'Group 12 · Department 5');
  assert.equal(freshTargetLabel(rule('r', { freshGroupId: 12 })), 'Group 12');
  assert.equal(freshTargetLabel(rule('r', { freshDepartmentId: 5 })), 'Department 5');
  assert.equal(freshTargetLabel(rule('r', { freshCompanyId: 8, freshProductId: 3 })), 'Company 8 · Product 3');
  assert.equal(freshTargetLabel(rule('r', { freshGroupId: 12, freshCompanyId: 8 })), 'Group 12 · Company 8');
  assert.equal(freshTargetLabel(rule('r', { freshWorkspaceId: 3, freshGroupId: 12 })), 'Workspace 3 · Group 12');
  assert.equal(freshTargetLabel(rule('r', { freshWorkspaceId: 3 })), 'Workspace 3');
  assert.equal(freshTargetLabel(rule('r', { freshWorkspaceId: 0 })), 'No group or department');
  assert.equal(freshTargetLabel(rule('r')), 'No group or department');
  assert.equal(freshTargetLabel(rule('r', { freshGroupId: 0, freshDepartmentId: NaN })), 'No group or department');
  assert.equal(freshTargetLabel(rule('r', { freshGroupId: null, freshDepartmentId: null })), 'No group or department');
});

test('buildTopology: connections to one site share a frame, unused connections are not drawn', () => {
  const conns = [jiraConn('j1', 'https://one.atlassian.net', 'Alpha'), jiraConn('j2', 'https://ONE.atlassian.net/', 'Beta'), jiraConn('j3', 'https://two.atlassian.net', 'Gamma'),
    jiraConn('j4', 'https://one.atlassian.net', 'Unused'), freshConn('f1', 'one.freshservice.com')];
  const rules = [rule('a', { jiraConnectionId: 'j1' }), rule('b', { jiraConnectionId: 'j2', jiraProjectKey: 'XYZ' }), rule('c', { jiraConnectionId: 'j3' })];
  const layout = buildTopology(rules, conns);
  const jiraSites = layout.sites.filter((s: any) => s.side === 'jira');
  assert.deepEqual(plain(jiraSites.map((s: any) => [s.id, s.label, s.connectionCount])), [
    ['site:jira:https://one.atlassian.net', 'one.atlassian.net', 2],
    ['site:jira:https://two.atlassian.net', 'two.atlassian.net', 1],
  ]);
  assert.deepEqual(plain(layout.connections.filter((c: any) => c.side === 'jira').map((c: any) => c.id)), ['conn:jira:j1', 'conn:jira:j2', 'conn:jira:j3']);
  assert.equal(layout.sites.filter((s: any) => s.side === 'fresh').length, 1);
  checkGeometry(layout, 3);

  const only = buildTopology([rules[1]], conns);
  assert.deepEqual(plain(only.connections.filter((c: any) => c.side === 'jira').map((c: any) => c.id)), ['conn:jira:j2']);
  assert.equal(only.sites.find((s: any) => s.side === 'jira').connectionCount, 1);
});

test('buildTopology: unreadable, unassigned and missing connections keep every rule', () => {
  const conns = [{ ...jiraConn('j1', 'https://x.net', 'Broken'), unreadable: true, config: undefined }, freshConn('f1', 'one.freshservice.com', 'freshservice', 'Fresh one'),
    jiraConn('j9', 'https://wrong.net', 'Jira in fresh slot'), jiraConn('j2', 'https://one.atlassian.net', 'Readable')];
  const rules = [
    rule('named', { jiraConnectionId: 'j2' }),
    rule('unreadable', { jiraConnectionId: 'j1' }),
    rule('nojira', { jiraConnectionId: null }),
    rule('nofresh', { freshConnectionId: undefined }),
    rule('none', { jiraConnectionId: null, freshConnectionId: null }),
    rule('missing', { jiraConnectionId: 'gone' }),
    rule('wrongtype', { freshConnectionId: 'j9' }),
  ];
  const layout = buildTopology(rules, conns);
  checkGeometry(layout, 7);
  const conn = (id: string) => layout.connections.find((c: any) => c.id === id);
  const site = (id: string) => layout.sites.find((s: any) => s.id === id);
  assert.deepEqual(plain([conn('conn:jira:j1').label, conn('conn:jira:j1').issue, conn('conn:jira:j1').connectionId]), ['Broken', 'unreadable', 'j1']);
  assert.equal(site('site:jira:?j1').label, 'Site unknown');
  assert.deepEqual(plain([conn('conn:jira:unassigned').label, conn('conn:jira:unassigned').issue, conn('conn:jira:unassigned').connectionId]), ['No Jira connection', 'unassigned', null]);
  assert.deepEqual(plain([conn('conn:fresh:unassigned').label, conn('conn:fresh:unassigned').issue]), ['No Freshworks connection', 'unassigned']);
  assert.equal(site('site:jira:unassigned').label, 'Not assigned');
  assert.equal(site('site:fresh:unassigned').label, 'Not assigned');
  assert.deepEqual(plain([conn('conn:jira:gone').label, conn('conn:jira:gone').issue]), ['Unknown connection', 'missing']);
  assert.equal(site('site:jira:?gone').label, 'Site unknown');
  assert.equal(conn('conn:fresh:j9').issue, 'missing');
  assert.equal(conn('conn:fresh:f1').issue, '');
  assert.deepEqual(plain(conn('conn:jira:unassigned').ruleIds.sort()), ['nojira', 'none']);
  assert.deepEqual(plain(conn('conn:fresh:unassigned').ruleIds.sort()), ['nofresh', 'none']);
  // Frames order: named, then Site unknown, then Not assigned.
  assert.deepEqual(plain(layout.sites.filter((s: any) => s.side === 'jira').map((s: any) => s.label)), ['one.atlassian.net', 'Site unknown', 'Site unknown', 'Not assigned']);
});

test('buildTopology: two rules between the same endpoints share boxes and have four edges', () => {
  const layout = buildTopology([rule('a', { freshGroupId: 3 }), rule('b', { freshGroupId: 3 })], BASE_CONNS);
  checkGeometry(layout, 2);
  assert.equal(layout.endpoints.length, 2);
  assert.equal(layout.connections.length, 2);
  for (const e of layout.endpoints) assert.deepEqual(plain(e.ruleIds), ['a', 'b']);
  assert.equal(layout.rules.length, 2);
  assert.equal(new Set(layout.edges.map((e: any) => e.d)).size, 4);
  assert.equal(layout.endpoints[0].id, 'end:jira:j1:ABC');
  assert.equal(layout.endpoints[1].id, 'end:fresh:f1:-:3:-:-:-');
});

test('buildTopology: endpoint sharing and ids', () => {
  const conns = [...BASE_CONNS, freshConn('f2', 'two.freshservice.com')];
  const input = [
    rule('a', { freshGroupId: 7, jiraProjectKey: ' abc ' }), rule('b', { freshGroupId: 7, freshConnectionId: 'f2' }),
    rule('c', { freshGroupId: 7, freshDepartmentId: 2 }), rule('d', { jiraProjectKey: '' }),
  ];
  const layout = buildTopology(input, conns);
  checkGeometry(layout, 4);
  const ids = layout.endpoints.map((e: any) => e.id);
  assert.ok(ids.includes('end:fresh:f1:-:7:-:-:-') && ids.includes('end:fresh:f2:-:7:-:-:-') && ids.includes('end:fresh:f1:-:7:2:-:-') && ids.includes('end:fresh:f1:-:-:-:-:-'));
  assert.ok(ids.includes('end:jira:j1:ABC') && ids.includes('end:jira:j1:'));
  // Rules of two companies, or of two products, hang on boxes of their own.
  assert.deepEqual(plain(buildTopology([rule('x', { freshCompanyId: 8 }), rule('y', { freshCompanyId: 9 }), rule('z', { freshCompanyId: 8, freshProductId: 3 })], conns)
    .endpoints.filter((e: any) => e.side === 'fresh').map((e: any) => e.id).sort()), ['end:fresh:f1:-:-:-:8:-', 'end:fresh:f1:-:-:-:8:3', 'end:fresh:f1:-:-:-:9:-']);
  // Two workspaces of one connection hang on boxes of their own; a rule without a workspace keeps its id with a leading `-`.
  const workspaces = buildTopology([rule('w2', { freshWorkspaceId: 2, freshGroupId: 7 }), rule('w3', { freshWorkspaceId: 3, freshGroupId: 7 }), rule('w0', { freshGroupId: 7 })], conns);
  assert.deepEqual(plain(workspaces.endpoints.filter((e: any) => e.side === 'fresh').map((e: any) => [e.id, e.label]).sort()), [
    ['end:fresh:f1:-:7:-:-:-', 'Group 7'], ['end:fresh:f1:2:7:-:-:-', 'Workspace 2 · Group 7'], ['end:fresh:f1:3:7:-:-:-', 'Workspace 3 · Group 7'],
  ]);
  assert.equal(layout.endpoints.find((e: any) => e.id === 'end:jira:j1:').label, 'No project');
  assert.equal(layout.endpoints.find((e: any) => e.id === 'end:fresh:f1:-:7:2:-:-').label, 'Group 7 · Department 2');
  assert.deepEqual(plain(layout.endpoints.find((e: any) => e.id === 'end:jira:j1:ABC').ruleIds.sort()), ['a', 'b', 'c']);
  // The chip holds the very rule object passed in: the dashboard changes a rule in place and reads it live.
  assert.equal(layout.rules.find((r: any) => r.id === 'rule:a').rule, input[0]);
  // An endpoint says whose it is.
  const owned = layout.endpoints.find((e: any) => e.id === 'end:fresh:f2:-:7:-:-:-');
  assert.deepEqual(plain([owned.connectionLabel, owned.siteLabel]), ['f2', 'two.freshservice.com']);
  const unowned = layout.endpoints.find((e: any) => e.id === 'end:jira:j1:ABC');
  assert.deepEqual(plain([unowned.connectionLabel, unowned.siteLabel]), ['j1', 'one.atlassian.net']);
});

/** The tip of an arrowhead path: its first point. */
const tip = (arrow: string) => arrow.match(/^M ([\d.]+) ([\d.]+)/)!.slice(1).map(Number);
/** The end point of a path made of M, C and H commands. */
const pathEnd = (d: string) => {
  let x = 0, y = 0;
  for (const [, cmd, args] of d.matchAll(/([MCH]) ([^MCH]*)/g)) {
    const n = args.match(/[\d.]+/g)!.map(Number);
    if (cmd === 'H') x = n[0]; else { x = n[n.length - 2]; y = n[n.length - 1]; }
  }
  return [x, y];
};
const pathStart = (d: string) => d.match(/^M ([\d.]+) ([\d.]+)/)!.slice(1).map(Number);
const pointsRight = (arrow: string) => { const nums = arrow.match(/[\d.]+/g)!.map(Number); return nums[2] < nums[0]; };

test('buildTopology: arrowheads sit at the chip only, one per line, and point the way of the rule', () => {
  const layout = buildTopology([
    rule('a', { direction: 'JIRA_TO_FRESH' }), rule('b', { direction: 'FRESH_TO_JIRA', freshGroupId: 1 }),
    rule('c', { direction: 'BIDIRECTIONAL', freshGroupId: 2 }), rule('d', { direction: 'SOMETHING', freshGroupId: 3 }),
  ], BASE_CONNS);
  const edge = (id: string, side: string) => layout.edges.find((e: any) => e.ruleId === id && e.side === side);
  const chip = (id: string) => layout.rules.find((r: any) => r.rule.id === id);
  // The chip reads: a `-> chip ->`, b `<- chip <-`, c `<- chip ->`; the tip of the one at the chip's own edge touches the chip.
  const expectArrow = (id: string, side: string, x: (c: any) => number, right: boolean) => {
    const e = edge(id, side);
    const c = chip(id);
    assert.equal(e.arrows.length, 1, `${id} ${side}`);
    assert.deepEqual(tip(e.arrows[0]), [x(c), c.y + c.height / 2], `${id} ${side} tip`);
    assert.equal(pointsRight(e.arrows[0]), right, `${id} ${side} direction`);
    assert.match(e.arrows[0], /Z$/);
  };
  const left = (c: any) => c.x;
  const right = (c: any) => c.x + c.width;
  expectArrow('a', 'jira', left, true);
  expectArrow('a', 'fresh', (c) => right(c) + M.arrow, true);
  expectArrow('b', 'jira', (c) => left(c) - M.arrow, false);
  expectArrow('b', 'fresh', right, false);
  expectArrow('c', 'jira', (c) => left(c) - M.arrow, false);
  expectArrow('c', 'fresh', (c) => right(c) + M.arrow, true);
  assert.deepEqual(plain(edge('d', 'jira').arrows), []);
  assert.deepEqual(plain(edge('d', 'fresh').arrows), []);
  assert.ok(layout.edges.every((e: any) => e.arrows.length <= 1));
});

test('buildTopology: no arrowhead at an endpoint, which other rules share', () => {
  const layout = buildTopology([
    rule('a', { direction: 'JIRA_TO_FRESH', freshGroupId: 3 }), rule('b', { direction: 'FRESH_TO_JIRA', freshGroupId: 3 }), rule('c', { direction: 'BIDIRECTIONAL', freshGroupId: 3 }),
  ], BASE_CONNS);
  assert.equal(layout.endpoints.length, 2, 'all three share both endpoints');
  for (const e of layout.edges) {
    assert.equal(e.arrows.length, 1);
    const at = e.side === 'jira' ? pathStart(e.d) : pathEnd(e.d);
    assert.notDeepEqual(tip(e.arrows[0]), at, `${e.ruleId} ${e.side}`);
    const chip = layout.rules.find((r: any) => r.rule.id === e.ruleId);
    const near = e.side === 'jira' ? chip.x : chip.x + chip.width;
    assert.ok(Math.abs(tip(e.arrows[0])[0] - near) <= M.arrow, `${e.ruleId} ${e.side} within one arrow of the chip`);
  }
});

test('buildTopology: edge paths join the right and left middles with horizontal tangents', () => {
  const layout = buildTopology([rule('a', { freshGroupId: 9 })], BASE_CONNS);
  const chip = layout.rules[0];
  const je = layout.endpoints.find((e: any) => e.side === 'jira');
  const fe = layout.endpoints.find((e: any) => e.side === 'fresh');
  const [jira, fresh] = layout.edges;
  assert.deepEqual(pathStart(jira.d), [je.x + je.width, je.y + je.height / 2]);
  assert.deepEqual(pathEnd(jira.d), [chip.x, chip.y + chip.height / 2]);
  assert.deepEqual(pathStart(fresh.d), [chip.x + chip.width, chip.y + chip.height / 2]);
  assert.deepEqual(pathEnd(fresh.d), [fe.x, fe.y + fe.height / 2]);
  const m = jira.d.match(/^M ([\d.]+) ([\d.]+) C ([\d.]+) ([\d.]+), ([\d.]+) ([\d.]+), ([\d.]+) ([\d.]+) H ([\d.]+)$/).slice(1).map(Number);
  assert.equal(m[3], m[1]);
  assert.equal(m[5], m[7]);
  assert.equal(m[2], (m[0] + m[6]) / 2);
  // Each line ends at its chip with a horizontal stub of one arrowhead length, so an arrowhead lies on a straight piece.
  const chipY = chip.y + chip.height / 2;
  assert.deepEqual([m[6], m[7], m[8]], [chip.x - M.arrow, chipY, chip.x]);
  const f = fresh.d.match(/^M ([\d.]+) ([\d.]+) H ([\d.]+) C ([\d.]+) ([\d.]+), ([\d.]+) ([\d.]+), ([\d.]+) ([\d.]+)$/).slice(1).map(Number);
  assert.deepEqual([f[0], f[1], f[2]], [chip.x + chip.width, chipY, chip.x + chip.width + M.arrow]);
  assert.equal(f[4], f[1]);
  assert.equal(f[6], f[8]);
  assert.equal(f[3], (f[2] + f[7]) / 2);
});

test('buildTopology: columns and empty input', () => {
  const empty = buildTopology([], []);
  assert.deepEqual(plain({ ...empty, width: 0 }), { width: 0, height: 2 * M.padding, sites: [], connections: [], endpoints: [], rules: [], edges: [] });
  const jiraX = M.padding, chipX = jiraX + M.nodeColumnWidth + M.columnGap, freshX = chipX + M.chipWidth + M.columnGap;
  assert.equal(empty.width, freshX + M.nodeColumnWidth + M.padding);
  const layout = buildTopology([rule('a')], BASE_CONNS);
  assert.equal(layout.rules[0].x, chipX);
  assert.equal(layout.rules[0].y, M.padding);
  assert.equal(layout.sites.find((s: any) => s.side === 'jira').x, jiraX);
  assert.equal(layout.sites.find((s: any) => s.side === 'fresh').x, freshX);
  const c = layout.connections[0], s = layout.sites[0], e = layout.endpoints[0];
  assert.equal(c.x, s.x + M.inset);
  assert.equal(e.x, c.x + M.inset);
  assert.equal(s.y, M.padding);
  assert.equal(c.y, s.y + M.siteHeader);
  assert.equal(c.height, M.connectionHeader + M.endpointHeight + M.inset);
  assert.equal(s.height, M.siteHeader + c.height + M.inset);
});

/** A mixed fixture of `count` rules over several sites, connections, projects and targets. */
function generated(count: number) {
  const conns = [
    jiraConn('j1', 'https://one.atlassian.net', 'J one'), jiraConn('j2', 'https://one.atlassian.net/', 'J two'), jiraConn('j3', 'https://two.atlassian.net', 'J three'),
    { ...jiraConn('j4', 'https://x.net', 'J broken'), unreadable: true, config: undefined },
    freshConn('f1', 'a.freshservice.com'), freshConn('f2', 'a.freshservice.com', 'freshservice', 'F two'), freshConn('f3', 'b.freshdesk.com', 'freshdesk'), freshConn('f4', 'c.freshservice.com'),
  ];
  const jiras = ['j1', 'j2', 'j3', 'j4', null, 'ghost'];
  const freshes = ['f1', 'f2', 'f3', 'f4', null];
  const directions = ['JIRA_TO_FRESH', 'FRESH_TO_JIRA', 'BIDIRECTIONAL'];
  const rules = Array.from({ length: count }, (_, i) => rule(`r${String(i).padStart(2, '0')}`, {
    name: `Rule ${(i * 7) % count}`, enabled: i % 5 !== 0, direction: directions[i % 3], jiraConnectionId: jiras[(i * 3) % jiras.length], freshConnectionId: freshes[(i * 2 + (i >> 3)) % freshes.length],
    jiraProjectKey: ['AAA', 'BBB', 'CCC', 'DDD'][(i * 5) % 4], freshGroupId: i % 3 ? (i % 4) + 1 : undefined, freshDepartmentId: i % 7 === 0 ? 4 : undefined,
  }));
  return { rules, conns };
}

test('buildTopology: geometry invariants on a mixed fixture and 50 rules, and speed', () => {
  for (const count of [7, 50]) {
    const { rules, conns } = generated(count);
    checkGeometry(buildTopology(rules, conns), count);
  }
  const { rules, conns } = generated(50);
  const started = performance.now();
  for (let i = 0; i < 20; i++) buildTopology(rules, conns);
  assert.ok(performance.now() - started < 800, 'twenty builds in well under a second');
  const layout = buildTopology(rules, conns);
  assert.ok(layout.sites.length > 4 && layout.endpoints.length > 10);
  // Chip order follows the Jira endpoints from top to bottom.
  const jiraY = layout.rules.map((r: any) => layout.endpoints.find((e: any) => e.id === r.jiraEndpointId).y);
  assert.deepEqual(plain(jiraY), [...jiraY].sort((a: number, b: number) => a - b));
});

test('buildTopology: the same layout for any input order', () => {
  const { rules, conns } = generated(30);
  const expected = plain(buildTopology(rules, conns));
  let seed = 7;
  const shuffle = <T>(list: T[]) => {
    const copy = [...list];
    for (let i = copy.length - 1; i > 0; i--) { seed = (seed * 1103515245 + 12345) % 2147483648; const j = seed % (i + 1); [copy[i], copy[j]] = [copy[j], copy[i]]; }
    return copy;
  };
  for (let i = 0; i < 5; i++) assert.deepEqual(plain(buildTopology(shuffle(rules), shuffle(conns))), expected);
});

test('buildTopology: Freshworks side is ordered to follow its chips', () => {
  const conns = [...BASE_CONNS, freshConn('f2', 'zzz.freshservice.com')];
  // Rule "a" sorts first by Jira project; its Freshworks target is on the site that sorts last by name.
  const layout = buildTopology([rule('a', { jiraProjectKey: 'AAA', freshConnectionId: 'f2' }), rule('b', { jiraProjectKey: 'BBB', freshConnectionId: 'f1' })], conns);
  const fresh = layout.sites.filter((s: any) => s.side === 'fresh');
  assert.deepEqual(plain(fresh.map((s: any) => s.label)), ['zzz.freshservice.com', 'one.freshservice.com']);
  assert.ok(fresh[0].y < fresh[1].y);
});

test('buildTopology: a column is bounded by the last chip when frames interleave in chip order', () => {
  // 25 Jira projects, each with one rule to Freshworks connection A and one to B, a group of its own per rule.
  const conns = [jiraConn('j1', 'https://one.atlassian.net'), freshConn('fa', 'a.freshservice.com'), freshConn('fb', 'b.freshservice.com')];
  const rules = Array.from({ length: 50 }, (_, i) => rule(`r${String(i).padStart(2, '0')}`, {
    jiraProjectKey: `P${String(i >> 1).padStart(2, '0')}`, freshConnectionId: i % 2 ? 'fb' : 'fa', freshGroupId: i + 1,
  }));
  const layout = buildTopology(rules, conns);
  checkGeometry(layout, 50);
  const last = layout.rules.at(-1);
  const chipsBottom = last.y + last.height;
  assert.equal(layout.height, chipsBottom + M.padding, 'the node columns do not extend the canvas');
  const freshSites = layout.sites.filter((s: any) => s.side === 'fresh');
  assert.equal(freshSites.length, 2);
  for (const s of layout.sites) assert.ok(s.y + s.height <= chipsBottom, `${s.id} ends at or above the last chip`);
  assert.ok(freshSites[0].y + freshSites[0].height < freshSites[1].y, 'the two frames stack in order');
});

test('buildTopology: a layout that stays clear of the ceiling keeps every endpoint at its wish', () => {
  // Five rules on project AAA, five on BBB, all to one group: each endpoint sits at the mean centre of its chips.
  const rules = Array.from({ length: 10 }, (_, i) => rule(`r${i}`, { jiraProjectKey: i < 5 ? 'AAA' : 'BBB', freshGroupId: 3 }));
  const layout = buildTopology(rules, BASE_CONNS);
  checkGeometry(layout, 10);
  const centre = (i: number) => M.padding + i * (M.chipHeight + M.chipGap) + M.chipHeight / 2;
  const wished = (from: number, to: number) => {
    let sum = 0;
    for (let i = from; i < to; i++) sum += centre(i);
    return Math.round(sum / (to - from) - M.endpointHeight / 2);
  };
  const y = (id: string) => layout.endpoints.find((e: any) => e.id === id).y;
  assert.equal(y('end:jira:j1:AAA'), wished(0, 5));
  assert.equal(y('end:jira:j1:BBB'), wished(5, 10));
  assert.equal(y('end:fresh:f1:-:3:-:-:-'), wished(0, 10));
});

test('buildTopology: chips inside one Jira endpoint are in human order', () => {
  const conns = [jiraConn('j1', 'https://one.atlassian.net'), freshConn('fp', 'one.freshservice.com', 'freshservice', 'prod'), freshConn('fs', 'one.freshservice.com', 'freshservice', 'Staging'),
    freshConn('fz', 'zeta.freshservice.com', 'freshservice', 'Alpha'), freshConn('fb', 'beta.freshservice.com', 'freshservice', 'Zulu')];
  const order = (rules: any[]) => buildTopology(rules, conns).rules.map((c: any) => c.rule.id);
  const at = (id: string, connection: string, group: number | null, over: Record<string, unknown> = {}) => rule(id, { freshConnectionId: connection, freshGroupId: group, ...over });
  // Groups as numbers, not as text.
  assert.deepEqual(order([at('g100', 'fp', 100), at('g5', 'fp', 5), at('g12', 'fp', 12)]), ['g5', 'g12', 'g100']);
  // A connection name 'prod' comes before 'Staging' (case-insensitive), whatever the group.
  assert.deepEqual(order([at('s1', 'fs', 1), at('p9', 'fp', 9)]), ['p9', 's1']);
  // The site label comes before the connection label.
  assert.deepEqual(order([at('z', 'fz', 1), at('b', 'fb', 1)]), ['b', 'z']);
  // Department after group; an absent group or department after a present one; a rule without connection last.
  assert.deepEqual(order([
    at('none', 'fp', null), at('g5', 'fp', 5), at('g5d9', 'fp', 5, { freshDepartmentId: 9 }), at('g5d2', 'fp', 5, { freshDepartmentId: 2 }), at('d1', 'fp', null, { freshDepartmentId: 1 }),
    at('unassigned', null as never, 1),
  ]), ['g5d2', 'g5d9', 'g5', 'd1', 'none', 'unassigned']);
  // Company, then product, after group and department.
  assert.deepEqual(order([
    at('none', 'fp', null), at('c9', 'fp', null, { freshCompanyId: 9 }), at('c2p4', 'fp', null, { freshCompanyId: 2, freshProductId: 4 }), at('c2p3', 'fp', null, { freshCompanyId: 2, freshProductId: 3 }), at('p1', 'fp', null, { freshProductId: 1 }),
  ]), ['c2p3', 'c2p4', 'c9', 'p1', 'none']);
  // The workspace comes first, as a number, before group and department; none after a present one.
  assert.deepEqual(order([
    at('none', 'fp', 1), at('w10', 'fp', 1, { freshWorkspaceId: 10 }), at('w2g9', 'fp', 9, { freshWorkspaceId: 2 }), at('w2g1', 'fp', 1, { freshWorkspaceId: 2 }),
  ]), ['w2g1', 'w2g9', 'w10', 'none']);
  // Then the rule name (digits as numbers), then the rule id.
  assert.deepEqual(order([at('x', 'fp', 1, { name: 'Rule 10' }), at('y', 'fp', 1, { name: 'Rule 9' }), at('w', 'fp', 1, { name: 'rule 9' })]), ['w', 'y', 'x']);
});

test('topologyNode and topologyNeighbour', () => {
  const conns = [jiraConn('j1', 'https://one.atlassian.net', 'J1'), freshConn('f1', 'one.freshservice.com'), jiraConn('j2', 'https://one.atlassian.net', 'J2')];
  const layout = buildTopology([
    rule('a', { jiraProjectKey: 'AAA' }), rule('b', { jiraProjectKey: 'BBB', jiraConnectionId: 'j2', freshGroupId: 5 }),
  ], conns);
  const site = 'site:jira:https://one.atlassian.net';
  assert.deepEqual(plain(topologyNode(layout, site)), { id: site, kind: 'site', side: 'jira', label: 'one.atlassian.net', ruleIds: ['a', 'b'] });
  assert.deepEqual(plain(topologyNode(layout, 'conn:jira:j2')), { id: 'conn:jira:j2', kind: 'connection', side: 'jira', label: 'J2', ruleIds: ['b'] });
  assert.deepEqual(plain(topologyNode(layout, 'end:fresh:f1:-:5:-:-:-')), {
    id: 'end:fresh:f1:-:5:-:-:-', kind: 'endpoint', side: 'fresh', label: 'Group 5', ruleIds: ['b'], connectionLabel: 'f1', siteLabel: 'one.freshservice.com',
  });
  assert.equal(topologyNode(layout, 'rule:a'), null);
  assert.equal(topologyNode(layout, 'nope'), null);

  const jiraOrder = [site, 'conn:jira:j1', 'end:jira:j1:AAA', 'conn:jira:j2', 'end:jira:j2:BBB'];
  jiraOrder.forEach((id, i) => {
    assert.equal(topologyNeighbour(layout, id, 'ArrowDown'), jiraOrder[i + 1] ?? null, `down ${id}`);
    assert.equal(topologyNeighbour(layout, id, 'ArrowUp'), jiraOrder[i - 1] ?? null, `up ${id}`);
    assert.equal(topologyNeighbour(layout, id, 'ArrowLeft'), null);
  });
  assert.equal(topologyNeighbour(layout, site, 'ArrowRight'), 'rule:a');
  assert.equal(topologyNeighbour(layout, 'conn:jira:j2', 'ArrowRight'), 'rule:b');
  assert.equal(topologyNeighbour(layout, 'end:jira:j2:BBB', 'ArrowRight'), 'rule:b');

  const freshSite = 'site:fresh:one.freshservice.com\nfreshservice';
  const freshOrder = [freshSite, 'conn:fresh:f1', 'end:fresh:f1:-:-:-:-:-', 'end:fresh:f1:-:5:-:-:-'];
  freshOrder.forEach((id, i) => {
    assert.equal(topologyNeighbour(layout, id, 'ArrowDown'), freshOrder[i + 1] ?? null, `down ${id}`);
    assert.equal(topologyNeighbour(layout, id, 'ArrowUp'), freshOrder[i - 1] ?? null, `up ${id}`);
    assert.equal(topologyNeighbour(layout, id, 'ArrowRight'), null);
  });
  assert.equal(topologyNeighbour(layout, freshSite, 'ArrowLeft'), 'rule:a');
  assert.equal(topologyNeighbour(layout, 'end:fresh:f1:-:5:-:-:-', 'ArrowLeft'), 'rule:b');

  assert.equal(topologyNeighbour(layout, 'rule:a', 'ArrowLeft'), 'end:jira:j1:AAA');
  assert.equal(topologyNeighbour(layout, 'rule:a', 'ArrowRight'), 'end:fresh:f1:-:-:-:-:-');
  assert.equal(topologyNeighbour(layout, 'rule:a', 'ArrowUp'), null);
  assert.equal(topologyNeighbour(layout, 'rule:a', 'ArrowDown'), 'rule:b');
  assert.equal(topologyNeighbour(layout, 'rule:b', 'ArrowDown'), null);
  assert.equal(topologyNeighbour(layout, 'rule:b', 'ArrowUp'), 'rule:a');

  assert.equal(topologyNeighbour(layout, 'nope', 'ArrowDown'), null);
  assert.equal(topologyNeighbour(layout, site, 'Enter'), null);
  assert.equal(topologyNeighbour(layout, 'rule:a', 'a'), null);
});

test('drawTopologyEdges: groups, classes, selection order, clicks, redraw and no style attribute', () => {
  const layout = buildTopology([rule('a', { freshGroupId: 1 }), rule('b', { freshGroupId: 2, direction: 'JIRA_TO_FRESH' }), rule('c', { freshGroupId: 3, direction: 'SOMETHING' })], BASE_CONNS);
  const looks: Record<string, any> = {
    a: { selected: true, dimmed: false, disabled: true, failing: false },
    b: { selected: false, dimmed: true, disabled: false, failing: true },
    c: { selected: false, dimmed: false, disabled: false, failing: false },
  };
  const svg = new FakeElement('svg');
  svg.appendChild(new FakeElement('stale'));
  const picked: string[] = [];
  drawTopologyEdges(svg, layout, (id: string) => looks[id], (id: string) => picked.push(id));

  assert.equal(svg.children.length, 3);
  assert.deepEqual(svg.children.map((g) => g.attrs['data-rule-id']), ['b', 'c', 'a']);
  const classes = Object.fromEntries(svg.children.map((g) => [g.attrs['data-rule-id'], g.attrs.class]));
  assert.equal(classes.a, 'topology-edge is-selected is-disabled');
  assert.equal(classes.b, 'topology-edge is-dimmed is-failing');
  assert.equal(classes.c, 'topology-edge');
  assert.ok(svg.children.every((g) => g.name === 'g'));

  const group = (id: string) => svg.children.find((g) => g.attrs['data-rule-id'] === id)!;
  const kinds = (id: string) => group(id).children.map((p) => p.attrs.class);
  // Two lines, each with its hit path; one arrow per line for a known direction.
  assert.deepEqual(kinds('b'), ['topology-edge-line', 'topology-edge-arrow', 'topology-edge-hit', 'topology-edge-line', 'topology-edge-arrow', 'topology-edge-hit']);
  assert.deepEqual(kinds('c'), ['topology-edge-line', 'topology-edge-hit', 'topology-edge-line', 'topology-edge-hit']);
  const [line, , hit] = group('b').children;
  assert.equal(line.attrs.fill, 'none');
  assert.equal(hit.attrs.fill, 'none');
  assert.equal(line.attrs.d, layout.edges.find((e: any) => e.ruleId === 'b').d);
  assert.equal(hit.attrs.d, line.attrs.d);

  hit.listeners.click[0]();
  group('a').children.filter((p) => p.attrs.class === 'topology-edge-hit').forEach((p) => p.listeners.click[0]());
  assert.deepEqual(picked, ['b', 'a', 'a']);

  looks.a = { selected: false, dimmed: false, disabled: false, failing: false };
  looks.c = { selected: true, dimmed: false, disabled: false, failing: false };
  drawTopologyEdges(svg, layout, (id: string) => looks[id], () => {});
  assert.deepEqual(svg.children.map((g) => g.attrs['data-rule-id']), ['a', 'b', 'c']);
  assert.equal(svg.children.length, 3);
  assert.deepEqual(styled, []);
});
