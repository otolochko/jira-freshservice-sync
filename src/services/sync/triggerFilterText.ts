/** The shape and the text of a condition tree, shared by the server and the rule editor. Imports only types: the browser bundle includes it. */
import type { TriggerFilterGroup, TriggerFilterNode } from '../../types/index.js';

/** True when the node is a condition group (has `match` and a `conditions` array). */
export function isFilterGroup(node: unknown): node is TriggerFilterGroup {
  return typeof node === 'object' && node !== null
    && 'match' in node && Array.isArray((node as { conditions?: unknown }).conditions);
}

/** Renders filter nodes as text, e.g. `a CONTAINS "x" AND (b EQUALS "y" OR c IS_EMPTY)`. */
export function describeTriggerFilters(nodes: TriggerFilterNode[]): string {
  const describe = (node: TriggerFilterNode): string => {
    if (isFilterGroup(node)) {
      return `(${node.conditions.map(describe).join(node.match === 'ANY' ? ' OR ' : ' AND ')})`;
    }
    return node.operator === 'IS_EMPTY' || node.operator === 'IS_NOT_EMPTY'
      ? `${node.field} ${node.operator}`
      : `${node.field} ${node.operator} "${node.value}"`;
  };
  return nodes.map(describe).join(' AND ');
}
