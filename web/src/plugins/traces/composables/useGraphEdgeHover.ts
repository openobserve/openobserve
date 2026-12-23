// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import {
  INFRA_ARROW_SIZE,
  INFRA_EDGE_WIDTH,
  NETWORK_EDGE_WIDTH,
  STILL_EDGE_CAP,
} from "@/utils/traces/convertTraceData";
import { TREE_EDGE, type TreeEdgeDatum } from "@/utils/traces/treeEdgeSeries";

interface HoverEdge {
  from: string | null;
  to: string;
  total_requests?: number;
  edge_kind?: string;
  down?: number;
}

const NONE_APPLIED = Symbol("none");
// ECharts blurs an item to a tenth of its opacity.
const BLURRED_NODE_OPACITY = 0.1;

/** One edge per (from, to), the busiest kept, in first-seen order: the order convertServiceGraphToNetwork gives ECharts. */
export function dedupeHoverEdges<T extends HoverEdge>(edges: readonly T[]): T[] {
  const edgeMap = new Map<string, T>();
  for (const edge of edges) {
    const key = `${edge.from}|||${edge.to}`;
    const kept = edgeMap.get(key);
    if (!kept || (edge.total_requests || 0) > (kept.total_requests || 0)) {
      edgeMap.set(key, edge);
    }
  }
  return Array.from(edgeMap.values());
}

type LineStyle = Record<string, unknown> & { opacity?: number };

/** Each drawn call or entity link's style, keyed as dedupeHoverEdges keys its edges. */
export function drawnLineStyles(
  links: readonly {
    source: string | null;
    target: string;
    lineStyle?: LineStyle;
    is_incident_link?: boolean;
  }[],
): Map<string, LineStyle> {
  return new Map(
    links
      .filter((link) => !link.is_incident_link && link.lineStyle)
      .map((link) => [`${link.source}|||${link.target}`, link.lineStyle as LineStyle]),
  );
}

// A merge replaces each link's whole style, so a link keeps what the converter drew it with.
export function hoverLinks(
  edges: readonly HoverEdge[],
  hoveredNodeId: string | null,
  drawn: ReadonlyMap<string, LineStyle> = new Map(),
) {
  return edges.map((edge) => {
    const style = drawn.get(`${edge.from}|||${edge.to}`);
    const isAdj =
      hoveredNodeId !== null && (edge.from === hoveredNodeId || edge.to === hoveredNodeId);
    return {
      source: edge.from,
      target: edge.to,
      // Keeps the native edge tooltip off after the merge.
      tooltip: { show: false },
      ...(edge.edge_kind ? { symbolSize: [0, INFRA_ARROW_SIZE] } : {}),
      ...(edge.edge_kind === "flow" || edge.edge_kind === "cabled"
        ? { symbol: ["none", "none"] }
        : {}),
      lineStyle: {
        width: edge.edge_kind ? INFRA_EDGE_WIDTH : NETWORK_EDGE_WIDTH,
        ...(edge.edge_kind === "flow" ? { cap: STILL_EDGE_CAP } : {}),
        ...style,
        type: edge.edge_kind === "flow" || (isAdj && !edge.edge_kind) ? "dashed" : "solid",
        opacity: hoveredNodeId !== null ? (isAdj ? 1 : 0.15) : (style?.opacity ?? 0.6),
      },
    };
  });
}

/** A node's whole path: its callers back to the entries and its callees down to the leaves, walked
 * over forward calls; a forward edge is on it when both ends lie on one side, a back edge when it touches the node. */
export function hoverPath(
  edges: readonly HoverEdge[],
  nodeId: string,
  // Calls that close a cycle: walked, each would make every node in the cycle both caller and callee.
  back: ReadonlySet<string> = new Set(),
) {
  const key = (edge: HoverEdge) => `${edge.from}|||${edge.to}`;
  const callers = new Map<string, string[]>();
  const callees = new Map<string, string[]>();
  const forward = edges.filter((e) => e.from !== null && !back.has(key(e)));
  const link = (map: Map<string, string[]>, near: string, far: string) => {
    const list = map.get(near);
    if (list) list.push(far);
    else map.set(near, [far]);
  };
  for (const { from, to } of forward) {
    link(callers, to, from as string);
    link(callees, from as string, to);
  }
  const reach = (next: ReadonlyMap<string, string[]>) => {
    const seen = new Set([nodeId]);
    const queue = [nodeId];
    for (let i = 0; i < queue.length; i++) {
      for (const far of next.get(queue[i]) ?? []) {
        if (!seen.has(far)) {
          seen.add(far);
          queue.push(far);
        }
      }
    }
    return seen;
  };
  const up = reach(callers);
  const down = reach(callees);
  const on = (edge: HoverEdge, side: Set<string>) =>
    side.has(edge.from as string) && side.has(edge.to);
  const keys = [
    ...forward.filter((e) => on(e, up) || on(e, down)),
    ...edges.filter((e) => back.has(key(e)) && (e.from === nodeId || e.to === nodeId)),
  ].map(key);
  return { nodes: new Set([...up, ...down]), edges: new Set(keys) };
}

/** Tree View's calls drawn against the rank direction, self calls included: each closes a cycle. */
export function treeBackEdges(drawn: readonly TreeEdgeDatum[]): Set<string> {
  const back = drawn.filter(({ value }) => value[TREE_EDGE.TIP] > 0);
  return new Set(back.map(({ source, target }) => `${source}|||${target}`));
}

type HoverPath = ReturnType<typeof hoverPath>;

/** Tree View's curves for a hover: a hovered node's own calls dash and flow, the rest of its `path`
 * (when given) shows solid, and every other curve fades as in `hoverLinks`. */
export function hoverTreeEdges(
  drawn: readonly TreeEdgeDatum[],
  hoveredNodeId: string | null,
  path?: HoverPath,
) {
  return drawn.map((datum) => {
    const isAdj =
      hoveredNodeId !== null && (datum.source === hoveredNodeId || datum.target === hoveredNodeId);
    const onPath = isAdj || !!path?.edges.has(`${datum.source}|||${datum.target}`);
    const value = [...datum.value];
    if (hoveredNodeId !== null) value[TREE_EDGE.OPACITY] = onPath ? 1 : 0.15;
    if (isAdj && value[TREE_EDGE.CALL]) value[TREE_EDGE.DASHED] = 1;
    return { ...datum, value };
  });
}

/** Tree View's nodes for a hover: those off the path fade as ECharts fades a blurred node. */
export function hoverTreeNodes<T extends { id: string; itemStyle?: object; label?: object }>(
  drawn: readonly T[],
  path: HoverPath | null,
): T[] {
  if (!path) return [...drawn];
  return drawn.map((node) =>
    path.nodes.has(node.id)
      ? node
      : {
          ...node,
          itemStyle: { ...node.itemStyle, opacity: BLURRED_NODE_OPACITY },
          label: { ...node.label, opacity: BLURRED_NODE_OPACITY },
        },
  );
}

/**
 * Applies the last hover state of one event dispatch and skips a state the chart already shows.
 * `apply` returns false when it could not write, so the next request still applies.
 */
export function createHoverScheduler(
  apply: (hoveredNodeId: string | null) => boolean,
  // A microtask lands before the next paint; a frame callback renders the chart twice per state.
  schedule: (cb: () => void) => number = (cb) => {
    queueMicrotask(cb);
    return 1;
  },
  cancel: (handle: number) => void = () => {},
) {
  let applied: string | null | typeof NONE_APPLIED = NONE_APPLIED;
  let pending: string | null = null;
  let hasPending = false;
  let frame = 0;

  const flush = () => {
    frame = 0;
    if (!hasPending) return;
    hasPending = false;
    if (pending === applied) return;
    if (apply(pending)) applied = pending;
  };

  return {
    request(hoveredNodeId: string | null) {
      pending = hoveredNodeId;
      hasPending = true;
      if (!frame) frame = schedule(flush);
    },
    /** The chart's links were replaced, so whatever it showed is gone. */
    reset() {
      applied = NONE_APPLIED;
    },
    dispose() {
      if (frame) cancel(frame);
      frame = 0;
      hasPending = false;
    },
  };
}
