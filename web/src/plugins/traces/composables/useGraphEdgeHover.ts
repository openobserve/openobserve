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

import { TREE_EDGE, type TreeEdgeDatum } from "@/utils/traces/treeEdgeSeries";

interface HoverEdge {
  from: string | null;
  to: string;
  total_requests?: number;
  edge_kind?: string;
  down?: number;
}

const NONE_APPLIED = Symbol("none");
/** How long the pointer must rest on an item before its hover shows, and how long a hover outlives it. */
export const HOVER_INTENT_MS = 200;
// ECharts blurs an item to a tenth of its opacity.
const BLURRED_NODE_OPACITY = 0.1;

const HOVER_STATE = "serviceGraphHover";

interface StateEl {
  states: Record<string, object>;
  currentStates: string[];
  useState(name: string, keepCurrentStates?: boolean, noAnimation?: boolean): unknown;
  removeState(name: string): void;
  getTextContent?(): StateEl | undefined;
}
type LookState = { style?: Record<string, unknown>; shape?: Record<string, number> };
/** Each element a hover restyles, with a key naming its look and the zrender state that draws it. */
export type HoverLookPlan = Map<StateEl, [string, LookState]>;

const OFF_EDGE: LookState = { style: { opacity: 0.15 } };
const ON_EDGE: LookState = { style: { opacity: 1 } };
const FLOW_EDGE: LookState = { style: { opacity: 1, lineDash: "dashed" } };
const OFF_NODE: LookState = { style: { opacity: BLURRED_NODE_OPACITY } };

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

/**
 * Applies the last hover state of one event dispatch and skips a state the chart already shows.
 * `apply` returns false when it could not write, so the next request still applies.
 */
export function createHoverScheduler(
  apply: (target: string | null) => boolean,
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
  let timer: ReturnType<typeof setTimeout> | undefined;
  let waiting: { target: string; delayMs: number } | null = null;

  const flush = () => {
    frame = 0;
    if (!hasPending) return;
    hasPending = false;
    if (pending === applied) return;
    if (apply(pending)) applied = pending;
  };

  const queue = (target: string | null) => {
    pending = target;
    hasPending = true;
    if (!frame) frame = schedule(flush);
  };

  // A delayed request lands only if no other request comes first, so a pointer
  // passing over items, gaps and edges leaves the hover as it was.
  const request = (target: string | null, delayMs = 0) => {
    clearTimeout(timer);
    timer = undefined;
    waiting = target !== null && delayMs > 0 ? { target, delayMs } : null;
    if (delayMs <= 0) queue(target);
    else if (target === applied && !hasPending) waiting = null;
    else {
      timer = setTimeout(() => {
        timer = undefined;
        waiting = null;
        queue(target);
      }, delayMs);
    }
  };

  const drop = () => {
    if (frame) cancel(frame);
    clearTimeout(timer);
    timer = undefined;
    waiting = null;
    frame = 0;
    hasPending = false;
  };

  return {
    request,
    /** The pointer moved, so an item waiting for it to rest waits again; leaving keeps its own clock. */
    nudge() {
      if (waiting) request(waiting.target, waiting.delayMs);
    },
    /** The chart's links were replaced: what it showed is gone, and a waiting hover names the old chart. */
    reset() {
      drop();
      applied = NONE_APPLIED;
    },
    dispose: drop,
  };
}

/** Draws a hover as a state on the drawn elements, so leaving it restores their own look and ECharts' states. */
export function createHoverLook() {
  let shown = new Map<StateEl, string>();
  const use = (el: StateEl, state: LookState) => {
    el.states[HOVER_STATE] = state;
    const text = el.getTextContent?.();
    if (text) text.states[HOVER_STATE] = state;
    el.useState(HOVER_STATE, true, true);
  };
  return {
    show(next: HoverLookPlan) {
      for (const [el, key] of shown) if (next.get(el)?.[0] !== key) el.removeState(HOVER_STATE);
      for (const [el, [key, state]] of next) if (shown.get(el) !== key) use(el, state);
      shown = new Map([...next].map(([el, [key]]) => [el, key]));
    },
    /** A redraw that re-rendered elements drops their states. */
    reapply() {
      for (const el of shown.keys())
        if (!el.currentStates.includes(HOVER_STATE) && el.states[HOVER_STATE])
          el.useState(HOVER_STATE, true, true);
    },
    clear() {
      for (const el of shown.keys()) el.removeState(HOVER_STATE);
      shown = new Map();
    },
  };
}

/** Tree View: nodes off the hovered path fade, its own calls dash, the rest of the path shows full. */
export function treeHoverPlan(
  plan: HoverLookPlan,
  nodeData: any,
  edgeData: any,
  drawn: readonly TreeEdgeDatum[],
  hoveredNodeId: string,
  path: HoverPath,
) {
  for (let i = 0; i < nodeData.count(); i++) {
    if (path.nodes.has(nodeData.getId(i))) continue;
    const symbol = nodeData.getItemGraphicEl(i)?.childAt(0);
    if (symbol) plan.set(symbol, ["off", OFF_NODE]);
  }
  drawn.forEach((datum, i) => {
    const group = edgeData?.getItemGraphicEl(i);
    if (!group) return;
    const [curve, arrow] = [group.childAt(0), group.childAt(1)];
    const isAdj = datum.source === hoveredNodeId || datum.target === hoveredNodeId;
    const onPath = isAdj || path.edges.has(`${datum.source}|||${datum.target}`);
    const resting = datum.value[TREE_EDGE.OPACITY] === 1;
    if (!onPath) {
      plan.set(curve, ["off", OFF_EDGE]);
      if (arrow) plan.set(arrow, ["off", OFF_EDGE]);
      return;
    }
    if (isAdj && datum.value[TREE_EDGE.CALL]) plan.set(curve, ["flow", FLOW_EDGE]);
    else if (!resting) plan.set(curve, ["on", ON_EDGE]);
    if (arrow && !resting) plan.set(arrow, ["on", ON_EDGE]);
  });
}

/** Graph View: ECharts fades what is off the hovered node itself; its own calls dash under a larger arrowhead. */
export function graphHoverPlan(
  plan: HoverLookPlan,
  graphModel: any,
  hoveredNodeId: string,
  kinds: ReadonlyMap<string, string | undefined>,
  arrowSize?: number,
) {
  const edgeData = graphModel.getEdgeData();
  graphModel.getGraph().eachEdge((edge: any) => {
    if (edgeData.getRawDataItem(edge.dataIndex)?.is_incident_link) return;
    const el = edge.getGraphicEl();
    const line = el?.childOfName("line");
    if (!line) return;
    const arrow = el.childOfName("toSymbol");
    const [from, to] = [edge.node1.id, edge.node2.id];
    if (from !== hoveredNodeId && to !== hoveredNodeId) {
      plan.set(line, ["off", OFF_EDGE]);
      if (arrow) plan.set(arrow, ["off", OFF_EDGE]);
      return;
    }
    if (kinds.get(`${from}|||${to}`)) {
      plan.set(line, ["on", ON_EDGE]);
      if (arrow) plan.set(arrow, ["on", ON_EDGE]);
      return;
    }
    plan.set(line, ["flow", FLOW_EDGE]);
    if (!arrow) return;
    const { x, y, width, height } = arrow.shape;
    const k = arrowSize && height ? arrowSize / height : 1;
    plan.set(arrow, [
      "flow",
      {
        style: { opacity: 1 },
        shape: { x: x * k, y: y * k, width: width * k, height: height * k },
      },
    ]);
  });
}
