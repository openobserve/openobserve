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

/** Nothing flows on a silent edge, so it stays thin and dotted, and never animates. */
export const SILENT_EDGE_DASH = [2, 4];
export const SILENT_EDGE_WIDTH = 1.5;
/** Marks an edge that must not animate: zrender rescales a dash with the view, but never a line cap. */
export const STILL_EDGE_CAP = "round";

/** Silent: no calls where calls are expected. Idle: no calls now and none expected. */
export type TopologyState = "silent" | "idle";

export interface TopologyExpectation {
  /** The shortest of 5, 15 and 60 minutes in which the key usually carries 10 calls. */
  window_minutes: 5 | 15 | 60;
  /** Calls the key usually carries in that window. */
  calls: number;
}

/** Fields the remembered read adds to every node and edge of the topology. */
export interface TopologyStateFields {
  state?: TopologyState | null;
  /** Seen in the last fourteen days but missing from the live result. */
  remembered?: boolean;
  /** Microseconds, on the 5-minute grid. */
  last_seen?: number | null;
  expected?: TopologyExpectation | null;
}

export interface TopologyNode extends TopologyStateFields {
  id: string;
  label?: string;
  requests?: number;
  errors?: number;
  error_rate?: number;
  service_type?: string;
}

export interface TopologyEdge extends TopologyStateFields {
  from: string | null;
  to: string;
  total_requests?: number;
  failed_requests?: number;
  error_rate?: number;
  p50_latency_ns?: number;
  p95_latency_ns?: number;
  p99_latency_ns?: number;
  connection_type?: string;
}

export interface Topology {
  nodes: TopologyNode[];
  edges: TopologyEdge[];
}

export const isSilent = (item: TopologyStateFields | null | undefined) => item?.state === "silent";

export const isRememberedIdle = (item: TopologyStateFields | null | undefined) =>
  !!item?.remembered && item.state === "idle";

/** A remembered node with no calls in the view has no health tier, so it draws a grey ring. */
export const hasNoTier = (node: { remembered?: boolean; requests?: number | null }) =>
  !!node.remembered && !node.requests;

const isKept = (node: { id: string; label?: string }, keep?: ReadonlySet<string>) =>
  !!keep && (keep.has(node.id) || (!!node.label && keep.has(node.label)));

/** Remembered idle nodes "Show idle" reveals; one on the end of a silent edge stays drawn with it. */
function hiddenIdleNodes(
  graph: {
    nodes: ({ id: string; label?: string } & TopologyStateFields)[];
    edges: ({ from: string | null; to: string } & TopologyStateFields)[];
  },
  keep?: ReadonlySet<string>,
): Set<string> {
  const onSilentEdge = new Set<string>();
  for (const e of graph.edges) {
    if (!isSilent(e)) continue;
    onSilentEdge.add(e.to);
    if (e.from !== null) onSilentEdge.add(e.from);
  }
  return new Set(
    graph.nodes
      .filter((n) => isRememberedIdle(n) && !isKept(n, keep) && !onSilentEdge.has(n.id))
      .map((n) => n.id),
  );
}

/** Drops remembered idle nodes and edges; a live idle one draws as it does today. Nodes named in `keep` stay. */
export function withoutRememberedIdle<
  N extends { id: string; label?: string } & TopologyStateFields,
  E extends { from: string | null; to: string } & TopologyStateFields,
>(graph: { nodes: N[]; edges: E[] }, keep?: ReadonlySet<string>): { nodes: N[]; edges: E[] } {
  const hidden = hiddenIdleNodes(graph, keep);
  if (!hidden.size && !graph.edges.some(isRememberedIdle)) return graph;
  return {
    nodes: graph.nodes.filter((n) => !hidden.has(n.id)),
    edges: graph.edges.filter(
      (e) => !isRememberedIdle(e) && !hidden.has(e.to) && !(e.from !== null && hidden.has(e.from)),
    ),
  };
}

/** What "Show idle" reveals: idle nodes, plus idle edges between nodes that stay drawn. */
export function rememberedIdleCount(
  graph: {
    nodes: ({ id: string; label?: string } & TopologyStateFields)[];
    edges: ({ from: string | null; to: string } & TopologyStateFields)[];
  },
  keep?: ReadonlySet<string>,
): number {
  const idleNodes = hiddenIdleNodes(graph, keep);
  const idleEdges = graph.edges.filter(
    (e) => isRememberedIdle(e) && !idleNodes.has(e.to) && !(e.from && idleNodes.has(e.from)),
  );
  return idleNodes.size + idleEdges.length;
}
