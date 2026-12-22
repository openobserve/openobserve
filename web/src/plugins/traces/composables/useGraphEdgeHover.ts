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

interface HoverEdge {
  from: string | null;
  to: string;
  total_requests?: number;
  edge_kind?: string;
  down?: number;
}

const NONE_APPLIED = Symbol("none");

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

// At rest an edge takes `restOpacity`, so an incident view's quiet edges stay quiet after a hover.
export function hoverLinks(
  edges: readonly HoverEdge[],
  hoveredNodeId: string | null,
  restOpacity: (edge: HoverEdge) => number = () => 0.6,
  bendOf: (edge: HoverEdge) => number = () => 0,
  // A merge replaces the whole link, so a cable with a link down must be handed its colour again.
  cableDownColor?: string,
) {
  return edges.map((edge) => {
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
        type: edge.edge_kind === "flow" || (isAdj && !edge.edge_kind) ? "dashed" : "solid",
        opacity: hoveredNodeId !== null ? (isAdj ? 1 : 0.15) : restOpacity(edge),
        ...(edge.edge_kind ? { curveness: bendOf(edge) } : {}),
        ...(cableDownColor && edge.edge_kind === "cabled" && (edge.down ?? 0) > 0
          ? { color: cableDownColor }
          : {}),
        ...(edge.edge_kind === "flow" ? { cap: STILL_EDGE_CAP } : {}),
      },
    };
  });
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
