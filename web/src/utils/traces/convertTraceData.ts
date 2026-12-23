import { toZonedTime } from "date-fns-tz";
import { resolveModelVendorLogo } from "./modelVendorLogo";
import { classifyEntity } from "./serviceClassification";
import { cssToken } from "@/utils/theme";
import { serviceHealthFromErrorRate, type ServiceHealthStatus } from "./serviceHealth";
import { gt, raw, type I18nText, type TranslateFn } from "@/types/i18n";
import { escapeHtml } from "@/utils/html";
import { dataZoomBrushStyle } from "@/utils/chartTheme";
import {
  incidentTitle,
  type DrawnIncidentLink,
  type InfraState,
  type NodeBadge,
} from "@/utils/incidents/incidentMap";
import type { DrawnEntity } from "./serviceGraphTopology";
import { FOLD_TIERS, type FoldTier, type FoldTooltip } from "@/utils/incidents/incidentFold";
import {
  TREE_EDGE_SERIES_ID,
  TREE_LOOP_REACH,
  treeEdgeDatum,
  treeEdgeRenderer,
  type TreeEdgeDatum,
} from "./treeEdgeSeries";

/** Node marks of the incident overlay, baked into the symbol. */
export interface NodeSymbolMarks {
  badge?: NodeBadge | null;
  entity?: { suspect: boolean };
}

/** What the incident overlay adds to graph view; Traces passes none. */
export interface NetworkOverlay {
  badges?: Map<string, NodeBadge>;
  incidentLinks?: DrawnIncidentLink[];
}

/** Tree View: the layered graph with request counts, its ranks across or down the canvas. */
export interface TreeLayout {
  orientation: "horizontal" | "vertical";
  /** How far up from the canvas bottom the overlays laid over it reach; nodes and labels stay above. */
  bottomInset?: number;
  /** The zoom controls' top-left corner; they reach the canvas' right and bottom edges. */
  zoomControls?: { left: number; top: number };
}

/** A Tree View label's width, and how far it sits off its node's centre. */
interface LabelBox {
  width: number;
  offset: number;
}

/** The tree view's comfortable node size; the graph view draws its nodes at it too. */
export const TREE_NODE_SYMBOL_SIZE = 30;
/** The tree view's comfortable label size; the graph view's labels match it. */
export const TREE_LABEL_FONT_SIZE = 12;

export const convertTraceData = (props: any, timezone: string) => {
  const options: any = {
    backgroundColor: "transparent",
    grid: {
      containLabel: true,
      left: "20",
      right: "20",
      top: "30",
      bottom: "0",
    },
    tooltip: {
      show: true,
      trigger: "axis",
      textStyle: {
        fontSize: 12,
      },
      axisPointer: {
        type: "cross",
        label: {
          show: true,
          fontsize: 12,
          formatter: (name: any) => {
            if (name.axisDimension == "x") return `${formatDate(new Date(name.value))}`;
            else return `${name?.value?.toFixed(2)}ms`;
          },
        },
      },
      formatter: function (name: any) {
        if (name.length == 0) return "";
        const date = new Date(name[0].data[0]);

        const options: any = {
          year: "numeric",
          month: "long",
          day: "numeric",
          hour: "2-digit",
          hourCycle: "h23", // Use a 24-hour cycle format without a day period.
          minute: "2-digit",
          second: "2-digit",
        };

        const formatter = new Intl.DateTimeFormat("en-US", options);
        const formattedDate = formatter.format(new Date(date));
        return `(${formattedDate} ${timezone}, <b>${name[0].value[1]}</b>)`;
      },
    },
    xAxis: {
      type: "time",
    },
    yAxis: {
      type: "value",
      axisLine: {
        show: true,
      },
      axisLabel: {
        formatter: function (name: any) {
          return `${name} ms`;
        },
      },
    },
    toolbox: {
      orient: "vertical",
      show: true,
      showTitle: false,
      tooltip: {
        show: false,
      },
      itemSize: 0,
      itemGap: 0,
      // it is used to hide toolbox buttons
      bottom: "100%",
      feature: {
        dataZoom: {
          brushStyle: dataZoomBrushStyle(),
          show: true,
          yAxisIndex: "none",
        },
      },
    },
    series: [
      {
        data: [...(props.data[0]?.x || [])]?.map((it: any, index: any) => [
          timezone != "UTC" ? toZonedTime(it, timezone) : it,
          props.data[0]?.y[index] || 0,
        ]),
        type: "scatter",
        emphasis: { focus: "series" },
        symbolSize: 5,
        itemStyle: {
          color: "#7A80C2",
        },
      },
    ],
  };
  return { options };
};

export const convertTimelineData = (props: any) => {
  const options = {
    dataZoom: [
      {
        type: "slider",
        xAxisIndex: 0,
        filterMode: "none",
        height: 20,
        bottom: 20,
        showDetail: false,
      },
    ],
    grid: {
      containLabel: true,
      left: "20",
      right: "20",
      top: "30",
      bottom: "40",
    },
    yAxis: {
      type: "category",
      axisTick: { show: false },
      splitLine: { show: false },
      axisLabel: { show: false },
    },
    xAxis: {
      type: "value",
      axisTick: { show: false },
      splitLine: { show: false },
      axisLabel: {
        formatter: (params: any) => {
          return params + "ms";
        },
      },
    },
    series: [
      {
        type: "bar",
        stack: "Total",
        silent: true,
        itemStyle: {
          borderColor: "transparent",
          color: "transparent",
        },
        emphasis: {
          itemStyle: {
            borderColor: "transparent",
            color: "transparent",
          },
        },
        data: props.value.data.map((it: any) => it.x0),
      },
      {
        type: "bar",
        stack: "Total",
        barWidth: "100%",
        barCategoryGap: "0%",
        data: props.value.data.map((it: any) => ({
          value: it.x1 - it.x0,
          itemStyle: { color: it.fillcolor },
        })),
      },
    ],
  };
  return { options };
};

export const convertTraceServiceMapData = (
  data: any,
  treeDepth: number = 3,
  enableMultiRootHandling: boolean = false,
) => {
  // Handle multiple root nodes properly for ECharts tree when enabled
  let treeData = data;
  let layoutConfig: any = {};

  if (enableMultiRootHandling && Array.isArray(data) && data.length > 1) {
    // Multiple root services - create a virtual root that doesn't affect layout
    treeData = [
      {
        name: "",
        children: data,
        symbol: "none", // Completely hide the symbol
        symbolSize: 1, // Minimal size to avoid layout calculation issues
        label: {
          show: false, // Hide the label
        },
        lineStyle: {
          opacity: 0, // Hide connecting lines from virtual root
          width: 0, // No line width
        },
        itemStyle: {
          opacity: 0, // Make completely transparent
        },
      },
    ];

    // Use orthogonal layout for better multi-root visualization
    layoutConfig = {
      layout: "orthogonal",
      orient: "LR", // Left to right layout
      left: "5%",
      right: "5%",
      top: "5%",
      bottom: "5%",
    };
  }

  const options = {
    tooltip: {
      show: false,
    },
    series: [
      {
        type: "tree",
        data: treeData,
        symbolSize: 30,
        initialTreeDepth: treeDepth,
        roam: "move",
        expandAndCollapse: false,
        ...layoutConfig, // Apply layout config for multiple roots
        label: {
          position: "bottom",
          verticalAlign: "bottom",
          distance: 26,
          fontSize: 12,
        },
      },
    ],
  };
  return { options };
};

interface ForceSim {
  n: number;
  ne: number;
  nodeSlot: Int32Array;
  px: Float64Array;
  py: Float64Array;
  eu: number[];
  ev: number[];
  dispX: Float64Array;
  dispY: Float64Array;
  k: number;
  edgeRepelDist: number;
  reach: number;
  W: number;
  H: number;
  cellStart: Int32Array;
  cellNodes: Int32Array;
  cellOf: Int32Array;
}

const MAX_FORCE_GRID_CELLS = 1 << 20;
// Enough sweeps to clear what a settled layout leaves; a sweep only compares boxes that meet on x.
const OVERLAP_PASSES = 200;
// A crowd too dense for its canvas pushes back as much overlap as it clears; this many sweeps with no
// new low means the rest will not clear either.
const OVERLAP_PATIENCE = 10;
// A label's average glyph width in ems, the estimate convertHostmapData uses.
const LABEL_CHAR_WIDTH = 0.6;
// Clear space kept between two node-plus-label boxes.
const FORCE_BOX_GAP = 6;

// The force one edge pushes onto one node; maths and order match the original per-node loop.
const repelNodeFromEdge = (sim: ForceSim, s: number, e: number): void => {
  const { px, py, eu, ev, edgeRepelDist, k } = sim;
  if (s === eu[e] || s === ev[e]) return;
  const ax = px[eu[e]];
  const ay = py[eu[e]];
  const ex = px[ev[e]] - ax,
    ey = py[ev[e]] - ay;
  const len2 = ex * ex + ey * ey;
  if (len2 < 1) return;
  const pxs = px[s];
  const pys = py[s];
  const t = Math.max(0, Math.min(1, ((pxs - ax) * ex + (pys - ay) * ey) / len2));
  const cx = ax + t * ex,
    cy = ay + t * ey;
  const dx = pxs - cx,
    dy = pys - cy;
  const dist = Math.sqrt(dx * dx + dy * dy) || 0.01;
  if (dist < edgeRepelDist) {
    const force = ((edgeRepelDist - dist) / dist) * k * 0.8;
    sim.dispX[s] += (dx / dist) * force;
    sim.dispY[s] += (dy / dist) * force;
  }
};

const edgeRepulsionByNode = (sim: ForceSim): void => {
  for (let i = 0; i < sim.n; i++) {
    const s = sim.nodeSlot[i];
    for (let e = 0; e < sim.ne; e++) repelNodeFromEdge(sim, s, e);
  }
};

// Buckets nodes into reach-sized cells; false when a position falls outside [0,W]×[0,H].
const bucketNodes = (sim: ForceSim, cols: number, rows: number): boolean => {
  const { n, px, py, reach, W, H, cellOf, cellNodes } = sim;
  if (sim.cellStart.length !== cols * rows + 1) sim.cellStart = new Int32Array(cols * rows + 1);
  const cellStart = sim.cellStart;
  cellStart.fill(0);
  for (let s = 0; s < n; s++) {
    const x = px[s];
    const y = py[s];
    if (!(x >= 0 && x <= W && y >= 0 && y <= H)) return false;
    const c = Math.floor(y / reach) * cols + Math.floor(x / reach);
    cellOf[s] = c;
    cellStart[c + 1]++;
  }
  for (let c = 0; c < cols * rows; c++) cellStart[c + 1] += cellStart[c];
  const fill = cellStart.slice(0, cols * rows);
  for (let s = 0; s < n; s++) cellNodes[fill[cellOf[s]]++] = s;
  return true;
};

/**
 * Edge-major edge repulsion over a uniform grid: each edge visits only cells within
 * `reach` of it. Every node closer than edgeRepelDist is still visited, in edge order.
 */
const edgeRepulsionByGrid = (sim: ForceSim): boolean => {
  const { px, py, eu, ev, reach, W, H } = sim;
  const cols = Math.floor(W / reach) + 1;
  const rows = Math.floor(H / reach) + 1;
  if (cols * rows > MAX_FORCE_GRID_CELLS || !bucketNodes(sim, cols, rows)) return false;
  const { cellStart, cellNodes } = sim;
  const clampCol = (v: number) => Math.max(0, Math.min(cols - 1, Math.floor(v / reach)));
  const clampRow = (v: number) => Math.max(0, Math.min(rows - 1, Math.floor(v / reach)));
  for (let e = 0; e < sim.ne; e++) {
    const ax = px[eu[e]];
    const ay = py[eu[e]];
    const ex = px[ev[e]] - ax;
    const ey = py[ev[e]] - ay;
    if (ex * ex + ey * ey < 1) continue;
    const c0 = clampCol(Math.min(ax, ax + ex) - reach);
    const c1 = clampCol(Math.max(ax, ax + ex) + reach);
    for (let c = c0; c <= c1; c++) {
      // Segment part whose x lies within reach of this column bounds the rows to scan.
      let t0 = 0;
      let t1 = 1;
      if (ex !== 0) {
        const ta = (c * reach - reach - ax) / ex;
        const tb = ((c + 1) * reach + reach - ax) / ex;
        t0 = Math.max(0, Math.min(ta, tb));
        t1 = Math.min(1, Math.max(ta, tb));
        if (t0 > t1) continue;
      }
      const y0 = ay + t0 * ey;
      const y1 = ay + t1 * ey;
      const r0 = clampRow(Math.min(y0, y1) - reach);
      const r1 = clampRow(Math.max(y0, y1) + reach);
      for (let r = r0; r <= r1; r++) {
        const cell = r * cols + c;
        for (let q = cellStart[cell]; q < cellStart[cell + 1]; q++)
          repelNodeFromEdge(sim, cellNodes[q], e);
      }
    }
  }
  return true;
};

/** Force mode puts a label below its node near the right or bottom edge, where one beside it would clip. */
export const forceLabelBelow = (x: number, y: number, width: number, height: number): boolean =>
  y >= height * 0.7 || x >= width * 0.72;

/** How far each node's node-plus-label box reaches left, right, up and down from its centre. */
interface BoxReach {
  l: Float64Array;
  r: Float64Array;
  t: Float64Array;
  b: Float64Array;
}

const newBoxReach = (m: number): BoxReach => ({
  l: new Float64Array(m),
  r: new Float64Array(m),
  t: new Float64Array(m),
  b: new Float64Array(m),
});

const setBoxReach = (
  reach: BoxReach,
  s: number,
  size: number,
  textWidth: number,
  below: boolean,
): void => {
  const half = size / 2;
  if (below) {
    const side = Math.max(half, textWidth / 2);
    reach.l[s] = side;
    reach.r[s] = side;
    reach.t[s] = half;
    reach.b[s] = half + NETWORK_LABEL_DISTANCE + NETWORK_LABEL_LINE;
  } else {
    const side = Math.max(half, NETWORK_LABEL_LINE / 2);
    reach.l[s] = half;
    reach.r[s] = half + NETWORK_LABEL_DISTANCE + textWidth;
    reach.t[s] = side;
    reach.b[s] = side;
  }
};

/**
 * Nudges each pair of node-plus-label boxes closer than FORCE_BOX_GAP apart along its axis of
 * least overlap, by just that overlap, keeping each box in `box`; a layout with none is left untouched.
 */
const separateBoxes = (
  x: Float64Array,
  y: Float64Array,
  reach: BoxReach,
  box: { left: number; top: number; right: number; bottom: number },
  relabel: (s: number) => void,
): void => {
  const { l, r, t, b } = reach;
  const order = Array.from({ length: x.length }, (_, s) => s);
  let least = Infinity;
  let stale = 0;
  for (let pass = 0; pass < OVERLAP_PASSES && stale < OVERLAP_PATIENCE; pass++) {
    order.forEach(relabel);
    // A sweep by left edge; a pass that moves nothing kept the order exact, so its early breaks were safe.
    order.sort((i, j) => x[i] - l[i] - (x[j] - l[j]) || i - j);
    let moved = false;
    let overlap = 0;
    for (let a = 0; a < order.length; a++) {
      const i = order[a];
      for (let c = a + 1; c < order.length; c++) {
        const j = order[c];
        if (x[j] - l[j] >= x[i] + r[i] + FORCE_BOX_GAP) break;
        const ox = Math.min(x[i] + r[i], x[j] + r[j]) - Math.max(x[i] - l[i], x[j] - l[j]);
        const oy = Math.min(y[i] + b[i], y[j] + b[j]) - Math.max(y[i] - t[i], y[j] - t[j]);
        // Sub-pixel slack, so float rounding after a nudge does not count as a fresh overlap.
        if (ox + FORCE_BOX_GAP <= 0.01 || oy + FORCE_BOX_GAP <= 0.01) continue;
        overlap += Math.min(ox, oy) + FORCE_BOX_GAP;
        // Nodes on one point have no offset to follow, so their indices pick the axis and side.
        const stacked = x[i] === x[j] && y[i] === y[j];
        const side = (d: number) => (d !== 0 ? Math.sign(d) : (i + j) % 4 < 2 ? 1 : -1);
        if (stacked ? (i + j) % 2 === 0 : ox <= oy) {
          const d = x[j] + (r[j] - l[j]) / 2 - x[i] - (r[i] - l[i]) / 2;
          const push = (side(d) * (ox + FORCE_BOX_GAP)) / 2;
          x[i] -= push;
          x[j] += push;
        } else {
          const d = y[j] + (b[j] - t[j]) / 2 - y[i] - (b[i] - t[i]) / 2;
          const push = (side(d) * (oy + FORCE_BOX_GAP)) / 2;
          y[i] -= push;
          y[j] += push;
        }
        moved = true;
      }
    }
    if (!moved) return;
    for (const s of order) {
      x[s] = Math.max(box.left + l[s], Math.min(box.right - r[s], x[s]));
      y[s] = Math.max(box.top + t[s], Math.min(box.bottom - b[s], y[s]));
    }
    stale = overlap < least ? 0 : stale + 1;
    least = Math.min(least, overlap);
  }
};

/** Fruchterman-Reingold layout from a circle, cooled and fitted to the padded canvas; unless
 * `separate` is false, node-plus-label boxes that still overlap are then nudged apart. */
export const computeForceLayout = (
  nodes: any[],
  edges: any[],
  width: number,
  height: number,
  separate = true,
): Map<string, { x: number; y: number }> => {
  const PAD_LEFT = 110;
  const PAD_RIGHT = 220; // extra right padding for label text overflow
  const PAD_TOP = 110;
  const PAD_BOTTOM = 200; // extra bottom padding so bottom-positioned labels don't clip
  const W = width - PAD_LEFT - PAD_RIGHT;
  const H = height - PAD_TOP - PAD_BOTTOM;
  const n = nodes.length;

  if (n === 0) return new Map();
  if (n === 1) return new Map([[nodes[0].id, { x: width / 2, y: height / 2 }]]);

  // Optimal spring length: scales with canvas area / node count
  const k = Math.sqrt((W * H) / n) * 1.0;

  // Duplicate ids share one position slot, so they move as one node.
  const slotOf = new Map<string, number>();
  const slotIds: string[] = [];
  const nodeSlot = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const id = nodes[i].id;
    let s = slotOf.get(id);
    if (s === undefined) {
      s = slotIds.length;
      slotOf.set(id, s);
      slotIds.push(id);
    }
    nodeSlot[i] = s;
  }
  const m = slotIds.length;
  const slotSize = new Float64Array(m);
  const slotText = new Float64Array(m);
  for (let i = 0; i < n; i++) {
    const s = nodeSlot[i];
    const name = String(nodes[i].name ?? nodes[i].label ?? nodes[i].id ?? "");
    slotSize[s] = Math.max(slotSize[s], nodes[i].symbolSize ?? TREE_NODE_SYMBOL_SIZE);
    slotText[s] = Math.max(slotText[s], name.length * TREE_LABEL_FONT_SIZE * LABEL_CHAR_WIDTH);
  }

  // ── 1. Initialise on a circle to avoid singularities ─────────────────────
  const px = new Float64Array(m);
  const py = new Float64Array(m);
  const r = Math.min(W, H) * 0.32;
  for (let i = 0; i < n; i++) {
    const angle = (2 * Math.PI * i) / n;
    px[nodeSlot[i]] = W / 2 + r * Math.cos(angle);
    py[nodeSlot[i]] = H / 2 + r * Math.sin(angle);
  }

  // Deduplicate edges (undirected for layout purposes). Only keep edges whose
  // BOTH endpoints have a position — a dangling endpoint would crash the loops.
  const seen = new Set<string>();
  const eu: number[] = [];
  const ev: number[] = [];
  edges.forEach((e: any) => {
    const su = slotOf.get(e.from);
    const sv = slotOf.get(e.to);
    if (su === undefined || sv === undefined) return;
    const key = [e.from, e.to].sort().join("→");
    if (!seen.has(key)) {
      seen.add(key);
      eu.push(su);
      ev.push(sv);
    }
  });
  const ne = eu.length;

  // ── 2. Simulation ─────────────────────────────────────────────────────────
  const ITERATIONS = 350;
  let temp = Math.min(W, H) * 0.3; // initial max displacement
  const cooling = temp / (ITERATIONS + 1);
  const edgeRepelDist = k * 1.2; // min clearance between a node and a passing edge
  // Bbox skip uses one extra pixel of slack so float rounding can never skip a node within reach.
  const reach = edgeRepelDist + 1;
  const dispX = new Float64Array(m);
  const dispY = new Float64Array(m);
  const sim: ForceSim = {
    n,
    ne,
    nodeSlot,
    px,
    py,
    eu,
    ev,
    dispX,
    dispY,
    k,
    edgeRepelDist,
    reach,
    W,
    H,
    cellStart: new Int32Array(0),
    cellNodes: new Int32Array(n),
    cellOf: new Int32Array(n),
  };
  // The grid adds a node's edge forces in the same edge order, which only holds when ids are unique.
  const useGrid = m === n && reach > 0 && Number.isFinite(reach) && W > 0 && H > 0;

  for (let iter = 0; iter < ITERATIONS; iter++) {
    dispX.fill(0);
    dispY.fill(0);

    // Repulsive forces — all pairs, in the original i<j order
    for (let i = 0; i < n; i++) {
      const su = nodeSlot[i];
      const ux = px[su];
      const uy = py[su];
      for (let j = i + 1; j < n; j++) {
        const sv = nodeSlot[j];
        const dx = ux - px[sv];
        const dy = uy - py[sv];
        const dist = Math.sqrt(dx * dx + dy * dy) || 0.01;
        const fr = (k * k) / dist;
        const nx = (dx / dist) * fr;
        const ny = (dy / dist) * fr;
        dispX[su] += nx;
        dispY[su] += ny;
        dispX[sv] -= nx;
        dispY[sv] -= ny;
      }
    }

    // Node-on-edge repulsion: push nodes away from edges they are not endpoints of
    if (!(useGrid && edgeRepulsionByGrid(sim))) edgeRepulsionByNode(sim);

    // Attractive forces — along edges only
    for (let e = 0; e < ne; e++) {
      const su = eu[e];
      const sv = ev[e];
      const dx = px[su] - px[sv];
      const dy = py[su] - py[sv];
      const dist = Math.sqrt(dx * dx + dy * dy) || 0.01;
      const fa = (dist * dist) / k;
      const nx = (dx / dist) * fa;
      const ny = (dy / dist) * fa;
      dispX[su] -= nx;
      dispY[su] -= ny;
      dispX[sv] += nx;
      dispY[sv] += ny;
    }

    // Apply displacements clamped by temperature, keep within working area
    for (let i = 0; i < n; i++) {
      const s = nodeSlot[i];
      const ddx = dispX[s];
      const ddy = dispY[s];
      const dlen = Math.sqrt(ddx * ddx + ddy * ddy) || 0.01;
      const scale = Math.min(dlen, temp) / dlen;
      px[s] = Math.max(0, Math.min(W, px[s] + ddx * scale));
      py[s] = Math.max(0, Math.min(H, py[s] + ddy * scale));
    }

    temp = Math.max(0, temp - cooling);
  }

  // ── 3. Normalise bounding box → full canvas with padding ─────────────────
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity;
  for (let s = 0; s < m; s++) {
    if (px[s] < minX) minX = px[s];
    if (px[s] > maxX) maxX = px[s];
    if (py[s] < minY) minY = py[s];
    if (py[s] > maxY) maxY = py[s];
  }
  const rangeX = maxX - minX || 1;
  const rangeY = maxY - minY || 1;

  // Scale uniformly so the layout fills without distortion, then centre
  const scale = Math.min(W / rangeX, H / rangeY);
  const offsetX = PAD_LEFT + (W - rangeX * scale) / 2;
  const offsetY = PAD_TOP + (H - rangeY * scale) / 2;

  for (let s = 0; s < m; s++) {
    px[s] = offsetX + (px[s] - minX) * scale;
    py[s] = offsetY + (py[s] - minY) * scale;
  }
  // A canvas smaller than its padding has no box to keep nodes in.
  if (separate && W > 0 && H > 0) {
    const reach = newBoxReach(m);
    // Labels flip below their nodes near the right and bottom edges, so each sweep re-reads them.
    const relabel = (s: number) =>
      setBoxReach(reach, s, slotSize[s], slotText[s], forceLabelBelow(px[s], py[s], width, height));
    separateBoxes(px, py, reach, { left: 0, top: 0, right: width, bottom: height }, relabel);
  }
  const result = new Map<string, { x: number; y: number }>();
  for (let s = 0; s < m; s++) result.set(slotIds[s], { x: px[s], y: py[s] });
  return result;
};

const FORCE_LAYOUT_CACHE_SIZE = 4;
const forceLayoutCache: { key: string; positions: Map<string, { x: number; y: number }> }[] = [];

/**
 * computeForceLayout memoized on what positions depend on: node id order, the
 * edges between known nodes, and the canvas size. Returns a fresh copy per call.
 */
export const computeForceLayoutMemo = (
  nodes: any[],
  edges: any[],
  width: number,
  height: number,
): Map<string, { x: number; y: number }> => {
  const ids = nodes.map((node: any) => node.id);
  const known = new Set(ids);
  const pairs: unknown[] = [];
  edges.forEach((e: any) => {
    if (known.has(e.from) && known.has(e.to)) pairs.push(e.from, e.to);
  });
  // Node sizes and names set the box spacing, so a badge or a renamed node must not reuse old positions.
  const sizes = nodes.map((node: any) => node.symbolSize);
  const names = nodes.map((node: any) => node.name ?? node.label);
  const key = JSON.stringify([ids, sizes, names, pairs, String(width), String(height)]);
  const hit = forceLayoutCache.findIndex((entry) => entry.key === key);
  let positions: Map<string, { x: number; y: number }>;
  if (hit >= 0) {
    positions = forceLayoutCache[hit].positions;
    forceLayoutCache.splice(hit, 1);
  } else {
    positions = computeForceLayout(nodes, edges, width, height);
  }
  forceLayoutCache.unshift({ key, positions });
  forceLayoutCache.length = Math.min(forceLayoutCache.length, FORCE_LAYOUT_CACHE_SIZE);
  return new Map(Array.from(positions, ([id, p]) => [id, { x: p.x, y: p.y }]));
};

// ── Service-type icon helper ──────────────────────────────────────────────────

const DATABASE_ICON_SVG =
  `<ellipse cx="12" cy="5" rx="9" ry="3"/>` +
  `<path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/>` +
  `<path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/>`;

// Server SVG — used as fallback when no rule matches
const SERVER_ICON_SVG =
  `<rect x="2" y="2" width="20" height="8" rx="2" ry="2"/>` +
  `<rect x="2" y="14" width="20" height="8" rx="2" ry="2"/>` +
  `<line x1="6" y1="6" x2="6.01" y2="6"/>` +
  `<line x1="6" y1="18" x2="6.01" y2="18"/>`;

/**
 * Authoritative kind → icon. Driven by the backend's service_type /
 * connection_type (database/queue/rpc/external) rather than guessing from the
 * node name. Returns null when there is no inferred type (a real instrumented
 * service), so the caller falls back to the name-regex SERVICE_ICON_RULES.
 *
 * The SVG paths mirror the corresponding entries in SERVICE_ICON_RULES so the
 * visual language stays consistent, but selection here is by explicit type,
 * not name matching.
 */
const KIND_ICON_SVG: Record<string, string> = {
  database: DATABASE_ICON_SVG,
  managed_db: DATABASE_ICON_SVG,
  host: SERVER_ICON_SVG,
  pod:
    `<path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/>` +
    `<path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/>`,
  workload:
    `<path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"/>` +
    `<path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"/>` +
    `<path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"/>`,
  k8s_node:
    `<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/>` +
    `<path d="M15 2v2M15 20v2M2 15h2M2 9h2M20 15h2M20 9h2M9 2v2M9 20v2"/>`,
  net_device:
    `<rect x="2" y="7" width="20" height="10" rx="2"/>` +
    `<line x1="6" y1="12" x2="6.01" y2="12"/><line x1="10" y1="12" x2="10.01" y2="12"/>` +
    `<line x1="14" y1="12" x2="14.01" y2="12"/><line x1="18" y1="12" x2="18.01" y2="12"/>`,
  queue:
    `<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/>` +
    `<line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/>` +
    `<line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/>`,
  rpc: `<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07A19.5 19.5 0 0 1 4.86 13a19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 3.77 2h3a2 2 0 0 1 2 1.72c.127.96.361 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l.91-.91a2 2 0 0 1 2.11-.45c.907.339 1.85.573 2.81.7A2 2 0 0 1 22 16.92z"/>`,
  external:
    `<circle cx="12" cy="12" r="10"/>` +
    `<line x1="2" y1="12" x2="22" y2="12"/>` +
    `<path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>`,
  // GenAI entity kinds (agent-graph feature). Bot / wrench / chip.
  agent:
    `<rect x="3" y="11" width="18" height="10" rx="2"/>` +
    `<circle cx="12" cy="5" r="2"/><path d="M12 7v4"/>` +
    `<line x1="8" y1="16" x2="8" y2="16"/><line x1="16" y1="16" x2="16" y2="16"/>`,
  tool: `<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.8 2.8-2.1-2.1 2.8-2.8z"/>`,
  model:
    `<rect x="6" y="6" width="12" height="12" rx="1"/>` +
    `<path d="M9 2v2M15 2v2M9 20v2M15 20v2M2 9h2M2 15h2M20 9h2M20 15h2"/>`,
};

/**
 * Return the raw SVG for a node's authoritative kind, or null when the node has
 * no inferred type (a real service) so the name-regex fallback runs.
 */
export function iconSvgForType(serviceType: string | undefined | null): string | null {
  if (!serviceType) return null;
  return KIND_ICON_SVG[serviceType] ?? null;
}

/**
 * Returns an ECharts image:// data URL containing a full SVG node:
 *   outer circle (health-based border) + monochrome Feather-style icon.
 * The icon is chosen from the authoritative service_type when present, else
 * inferred from the service name via keyword matching.
 */
// Ordered icon rules: first match wins. Priority: infra → data → domain → UI → default.
// Each SVG path is a 24×24 Feather-style stroke icon (no fill).
const SERVICE_ICON_RULES: { regex: RegExp; svg: string }[] = [
  // ── Infrastructure / networking ──────────────────────────────────────────
  {
    // Globe — API gateway, reverse proxy, ingress, router
    regex: /gateway|proxy|ingress|nginx|envoy|router/,
    svg:
      `<circle cx="12" cy="12" r="10"/>` +
      `<line x1="2" y1="12" x2="22" y2="12"/>` +
      `<path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>`,
  },
  {
    // Phone — gRPC, RPC, Thrift, Connect RPC
    regex: /\bgrpc\b|\brpc\b|thrift|connect/,
    svg: `<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07A19.5 19.5 0 0 1 4.86 13a19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 3.77 2h3a2 2 0 0 1 2 1.72c.127.96.361 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l.91-.91a2 2 0 0 1 2.11-.45c.907.339 1.85.573 2.81.7A2 2 0 0 1 22 16.92z"/>`,
  },
  {
    // Globe — outbound HTTP/REST/API call (span attribute "http", "https", "rest")
    regex: /\bhttp\b|\bhttps\b|\brest\b/,
    svg:
      `<circle cx="12" cy="12" r="10"/>` +
      `<line x1="2" y1="12" x2="22" y2="12"/>` +
      `<path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>`,
  },
  {
    // Wifi — websocket / realtime / streaming
    regex: /websocket|realtime|streaming|socket/,
    svg:
      `<path d="M5 12.55a11 11 0 0 1 14.08 0"/>` +
      `<path d="M1.42 9a16 16 0 0 1 21.16 0"/>` +
      `<path d="M8.53 16.11a6 6 0 0 1 6.95 0"/>` +
      `<line x1="12" y1="20" x2="12.01" y2="20"/>`,
  },
  {
    // Share network — message broker, queue, pubsub
    regex: /queue|kafka|rabbit|broker|mq|pubsub|event/,
    svg:
      `<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/>` +
      `<line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/>` +
      `<line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/>`,
  },
  {
    // Clock / cog — scheduler, cron, background worker, job, consumer
    regex: /schedul|cron|worker|job|consumer|processor/,
    svg: `<circle cx="12" cy="12" r="10"/>` + `<polyline points="12 6 12 12 16 14"/>`,
  },
  {
    // Sliders — config, consul, etcd, feature flag, feature toggle
    regex: /config|consul|etcd|flag|feature/,
    svg:
      `<line x1="4" y1="21" x2="4" y2="14"/>` +
      `<line x1="4" y1="10" x2="4" y2="3"/>` +
      `<line x1="12" y1="21" x2="12" y2="12"/>` +
      `<line x1="12" y1="8" x2="12" y2="3"/>` +
      `<line x1="20" y1="21" x2="20" y2="16"/>` +
      `<line x1="20" y1="12" x2="20" y2="3"/>` +
      `<line x1="1" y1="14" x2="7" y2="14"/>` +
      `<line x1="9" y1="8" x2="15" y2="8"/>` +
      `<line x1="17" y1="16" x2="23" y2="16"/>`,
  },
  {
    // Activity pulse — load generator, traffic simulator, telemetry, monitoring
    regex: /load|generator|traffic|benchmark|prometheus|grafana|otel|telemetry|monitor/,
    svg: `<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>`,
  },
  {
    // Bell — alert manager, alarm, incident
    regex: /alert|alarm|incident|pagerduty/,
    svg:
      `<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/>` +
      `<path d="M13.73 21a2 2 0 0 1-3.46 0"/>`,
  },
  // ── Data / storage ───────────────────────────────────────────────────────
  {
    // Database cylinder — any SQL/NoSQL/search engine
    regex: /database|elastic|opensearch|mongo|mysql|postgres|sqlite|oracle|cassandra|dynamo|\bdb\b/,
    svg:
      `<ellipse cx="12" cy="5" rx="9" ry="3"/>` +
      `<path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/>` +
      `<path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/>`,
  },
  {
    // Layers — in-memory cache
    regex: /cache|redis|memcache/,
    svg:
      `<polygon points="12 2 2 7 12 12 22 7 12 2"/>` +
      `<polyline points="2 17 12 22 22 17"/>` +
      `<polyline points="2 12 12 17 22 12"/>`,
  },
  {
    // Download arrow — data ingestion, pipeline, ETL, collector
    regex: /ingest|pipeline|etl|collector/,
    svg:
      `<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>` +
      `<polyline points="7 10 12 15 17 10"/>` +
      `<line x1="12" y1="15" x2="12" y2="3"/>`,
  },
  {
    // Minimize arrows — compactor, compressor, archiver (data compaction)
    regex: /compact|compress|archiv/,
    svg:
      `<polyline points="4 14 10 14 10 20"/>` +
      `<polyline points="20 10 14 10 14 4"/>` +
      `<line x1="10" y1="14" x2="3" y2="21"/>` +
      `<line x1="21" y1="3" x2="14" y2="10"/>`,
  },
  {
    // Image frame — image, media, asset, object storage
    regex: /image|photo|media|asset|storage|blob/,
    svg:
      `<rect x="3" y="3" width="18" height="18" rx="2" ry="2"/>` +
      `<circle cx="8.5" cy="8.5" r="1.5"/>` +
      `<polyline points="21 15 16 10 5 21"/>`,
  },
  // ── Auth / security ──────────────────────────────────────────────────────
  {
    // Shield — authentication, identity, SSO
    regex: /auth|sso|identity|login|oauth|keycloak/,
    svg: `<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>`,
  },
  // ── Search ───────────────────────────────────────────────────────────────
  {
    // Magnifier — search and query services
    regex: /search|quer/,
    svg: `<circle cx="11" cy="11" r="8"/>` + `<line x1="21" y1="21" x2="16.65" y2="16.65"/>`,
  },
  // ── AI / ML ──────────────────────────────────────────────────────────────
  {
    // CPU chip — ML, AI, inference, recommendation
    regex: /\bml\b|\bai\b|model|inference|predict|recommend|suggest/,
    svg:
      `<rect x="4" y="4" width="16" height="16" rx="2" ry="2"/>` +
      `<rect x="9" y="9" width="6" height="6"/>` +
      `<line x1="9" y1="1" x2="9" y2="4"/><line x1="15" y1="1" x2="15" y2="4"/>` +
      `<line x1="9" y1="20" x2="9" y2="23"/><line x1="15" y1="20" x2="15" y2="23"/>` +
      `<line x1="20" y1="9" x2="23" y2="9"/><line x1="20" y1="14" x2="23" y2="14"/>` +
      `<line x1="1" y1="9" x2="4" y2="9"/><line x1="1" y1="14" x2="4" y2="14"/>`,
  },
  // ── Domain / business ────────────────────────────────────────────────────
  {
    // Envelope — email, mail, notification, newsletter tools (listmonk etc.)
    regex: /email|mail|smtp|notification|notify|newsletter|listmonk/,
    svg:
      `<path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/>` +
      `<polyline points="22,6 12,13 2,6"/>`,
  },
  {
    // Credit card — payment, billing, invoice
    regex: /payment|\bpay\b|billing|invoice|stripe|paypal/,
    svg:
      `<rect x="1" y="4" width="22" height="16" rx="2" ry="2"/>` +
      `<line x1="1" y1="10" x2="23" y2="10"/>`,
  },
  {
    // Shopping cart — cart, basket, checkout, order
    regex: /cart|basket|checkout|order/,
    svg:
      `<circle cx="9" cy="21" r="1"/><circle cx="20" cy="21" r="1"/>` +
      `<path d="M1 1h4l2.68 13.39a2 2 0 0 0 2 1.61h9.72a2 2 0 0 0 2-1.61L23 6H6"/>`,
  },
  {
    // Truck — shipping, delivery, logistics
    regex: /ship|delivery|courier|logistic/,
    svg:
      `<rect x="1" y="3" width="15" height="13"/>` +
      `<polygon points="16 8 20 8 23 11 23 16 16 16 16 8"/>` +
      `<circle cx="5.5" cy="18.5" r="2.5"/><circle cx="18.5" cy="18.5" r="2.5"/>`,
  },
  {
    // Dollar sign — currency, accounting, finance, exchange
    regex: /currency|exchange|forex|accounting|finance|ledger/,
    svg:
      `<line x1="12" y1="1" x2="12" y2="23"/>` +
      `<path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>`,
  },
  {
    // File list — product catalog, inventory
    regex: /catalog|inventory|product|listing/,
    svg:
      `<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>` +
      `<polyline points="14 2 14 8 20 8"/>` +
      `<line x1="16" y1="13" x2="8" y2="13"/>` +
      `<line x1="16" y1="17" x2="8" y2="17"/>`,
  },
  {
    // Megaphone — ad, advertising, marketing
    regex: /\bad\b|\bads\b|advert|marketing/,
    svg:
      `<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>` +
      `<path d="M15.54 8.46a5 5 0 0 1 0 7.07"/>` +
      `<path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>`,
  },
  {
    // Document with plus — quote, pricing service
    regex: /quote|pricing/,
    svg:
      `<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>` +
      `<polyline points="14 2 14 8 20 8"/>` +
      `<line x1="12" y1="18" x2="12" y2="12"/>` +
      `<line x1="9" y1="15" x2="15" y2="15"/>`,
  },
  {
    // Bot/person — SRE agent, automation agent, bot
    regex: /\bagent\b|\bbot\b|sre|automation/,
    svg:
      `<path d="M12 2a4 4 0 1 0 0 8 4 4 0 0 0 0-8z"/>` +
      `<path d="M16 8v1a4 4 0 0 1-8 0V8"/>` +
      `<line x1="8" y1="13" x2="16" y2="13"/>` +
      `<rect x="8" y="13" width="8" height="8" rx="1"/>` +
      `<line x1="10" y1="17" x2="10.01" y2="17"/>` +
      `<line x1="14" y1="17" x2="14.01" y2="17"/>`,
  },
  // ── UI / client ──────────────────────────────────────────────────────────
  {
    // Monitor — web frontend, client app, browser
    regex: /frontend|\bweb\b|\bui\b|\bapp\b|client|browser/,
    svg:
      `<rect x="2" y="3" width="20" height="14" rx="2" ry="2"/>` +
      `<line x1="8" y1="21" x2="16" y2="21"/>` +
      `<line x1="12" y1="17" x2="12" y2="21"/>`,
  },
];

const ICON_CACHE_LIMIT = 2048;
const BADGE_VIEW_BOX = "-14 -14 84 84";
const INCIDENT_BADGE_CAP = 99;
/** "Possibly related" links are dashed without an arrowhead; the flow animation skips this dash. */
export const INCIDENT_RELATED_DASH = [6, 5];
/** Marks an edge that must not animate: zrender rescales a dash with the view, but never a line cap. */
export const STILL_EDGE_CAP = "round";
/** Bends an infra edge off the nodes it would cross: a flow within its column, an edge skipping one. */
export const INFRA_CURVENESS = 0.3;
/** A badged symbol's box is 84 units wide against 56, so its size grows by this to keep the disc. */
const BADGE_SYMBOL_SCALE = 84 / 56;
const nameIconCache = new Map<string, string>();
const iconDataUrlCache = new Map<string, string>();
const modelLogoDataUrlCache = new Map<string, string>();

const cacheSet = (cache: Map<string, string>, key: string, value: string): string => {
  if (cache.size >= ICON_CACHE_LIMIT) cache.clear();
  cache.set(key, value);
  return value;
};

const svgToDataUrl = (svg: string): string =>
  `data:image/svg+xml;base64,${btoa(encodeURIComponent(svg).replace(/%([0-9A-F]{2})/g, (_, p1) => String.fromCharCode(parseInt(p1, 16))))}`;

/**
 * Builds a `data:image/svg+xml;base64,...` URL for use in `<img src>` or CSS.
 * The circle border uses `borderColor`; the icon stroke adapts to `isDark`.
 */
export function getServiceIconDataUrl(
  name: string,
  isDark: boolean,
  borderColor: string,
  serviceType?: string | null,
  dashedRing = false,
  marks: NodeSymbolMarks = {},
): string {
  // Agents are the SUBJECT of the agent graph, so they get an accent treatment
  // that makes them the primary read WITHOUT touching the health border
  // (green/amber/red) — the icon disc is washed with an indigo tint and the
  // glyph is drawn in indigo. Indigo is deliberately outside the health palette
  // and distinct from the tool/model kind colours. Every other kind keeps the
  // neutral disc + gray glyph.
  const isAgent = serviceType === "agent";
  // Agent accent = indigo design tokens (deliberately outside the health
  // palette). Resolved from the token layer at runtime because the value is
  // baked into an SVG data-URI where `var(--…)` can't be used.
  const AGENT_ACCENT = isAgent
    ? isDark
      ? cssToken("--color-indigo-300", "#a5b4fc")
      : cssToken("--color-indigo-500", "#6366f1")
    : "";
  const iconColor = isAgent ? AGENT_ACCENT : isDark ? "#e4e7eb" : "#374151";
  const bgColor = isAgent
    ? isDark
      ? cssToken("--color-indigo-900", "#312e81") // dark indigo disc wash
      : cssToken("--color-indigo-50", "#eef2ff") // light indigo wash
    : isDark
      ? "#1a1f2e"
      : "#ffffff";

  // Authoritative kind (from backend service_type) wins; else fall back to
  // name-regex matching.
  const icon = iconSvgForType(serviceType) ?? iconSvgForName(name);
  // Template interpolation (not join) so undefined keys the same text it renders.
  const badge = isAgent ? null : (marks.badge ?? null);
  const badgeKey = badge ? `${badge.count}${badge.severity}` : "";
  const entity = isAgent ? null : (marks.entity ?? null);
  const entityKey = entity ? `entity${entity.suspect}` : "";
  const cacheKey = `${isAgent}\u0000${iconColor}\u0000${bgColor}\u0000${borderColor}\u0000${!!dashedRing}\u0000${badgeKey}\u0000${entityKey}\u0000${icon}`;
  const cached = iconDataUrlCache.get(cacheKey);
  if (cached !== undefined) return cached;

  // Agent nodes get an animated "radar ping" halo: concentric rings that expand
  // out from the disc and fade — the "getting encircled" effect that makes
  // agents the living focal point of the graph. We bake it into the node's own
  // symbol SVG (rather than an ECharts `graphic` overlay) so it is ALWAYS
  // centered on the node and pans/zooms with it — the overlay approach drifted
  // because `graphic` lives outside the roam-transformed series group. The graph
  // uses the SVG renderer (render-type="svg"), so SMIL <animate> runs natively.
  //
  // Geometry: agents use a padded viewBox (-24..80, 104 wide) so a ring can
  // expand to r≈46 without clipping while the disc stays r=24 at centre (52,52).
  // Non-agents keep the tight 56×56 box (disc r=24 at 28,28). Because the disc's
  // fraction of the box differs, the agent symbolSize is bumped ×~1.86 at the
  // call sites so the disc renders at the same pixel size as its neighbours.
  const cx = isAgent ? 52 : 28;
  const cy = isAgent ? 52 : 28;
  // A badge needs room past the disc's top-right edge; the padding keeps the disc centred on the node.
  const viewBox = isAgent ? "0 0 104 104" : badge ? BADGE_VIEW_BOX : "0 0 56 56";
  const iconTx = isAgent ? 40 : 16; // icon 24×24 top-left so it centres on disc

  // Two staggered rings → a continuous ripple rather than a single strobe.
  // stroke is the indigo agent accent; opacity + radius animate in lockstep.
  const pingRings = isAgent
    ? [0, 1]
        .map((k) => {
          const begin = `${k * 1.3}s`;
          return (
            `<circle cx="${cx}" cy="${cy}" r="24" fill="none" ` +
            `stroke="${AGENT_ACCENT}" stroke-width="2.5" opacity="0">` +
            `<animate attributeName="r" values="24;46" dur="2.6s" ` +
            `begin="${begin}" repeatCount="indefinite" ` +
            `calcMode="spline" keySplines="0.25 0.1 0.25 1" keyTimes="0;1"/>` +
            `<animate attributeName="opacity" values="0.55;0" dur="2.6s" ` +
            `begin="${begin}" repeatCount="indefinite"/>` +
            `<animate attributeName="stroke-width" values="2.5;0.5" dur="2.6s" ` +
            `begin="${begin}" repeatCount="indefinite"/>` +
            `</circle>`
          );
        })
        .join("")
    : "";

  const disc = entity
    ? entitySquareSvg(bgColor, borderColor, entity.suspect)
    : `<circle cx="${cx}" cy="${cy}" r="24" fill="${bgColor}" stroke="${borderColor}" stroke-width="4"${dashedRing ? ' stroke-dasharray="6 4" pathLength="150"' : ""}/>`;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}">` +
    pingRings +
    disc +
    `<g transform="translate(${iconTx},${iconTx})" fill="none" stroke="${iconColor}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">` +
    icon +
    `</g>` +
    (badge ? incidentBadgeSvg(badge, bgColor, iconColor) : "") +
    `</svg>`;

  return cacheSet(iconDataUrlCache, cacheKey, svgToDataUrl(svg));
}

function entitySquareSvg(bgColor: string, borderColor: string, suspect: boolean): string {
  const ring = suspect
    ? `<rect x="1" y="1" width="54" height="54" rx="13" fill="none" stroke="${cssToken("--color-amber-400", "#fbbf24")}" stroke-width="2" stroke-dasharray="5 3"/>`
    : "";
  return (
    ring +
    `<rect x="6" y="6" width="44" height="44" rx="9" fill="${bgColor}" stroke="${borderColor}" stroke-width="4"/>`
  );
}

// Name-regex icon match, memoized because the rule scan runs per node per render.
function iconSvgForName(name: string): string {
  // Normalize: lowercase and collapse hyphens/underscores to spaces so
  // "load-generator" and "load_generator" both match /load/ or /generator/.
  const n = (name || "").toLowerCase().replace(/[-_]/g, " ");
  const cached = nameIconCache.get(n);
  if (cached !== undefined) return cached;
  const matched = SERVICE_ICON_RULES.find(({ regex }) => regex.test(n));
  return cacheSet(nameIconCache, n, matched ? matched.svg : SERVER_ICON_SVG);
}

/**
 * Compose a vendor brand logo into the SAME 56×56 circle+border frame the chip
 * icons use, so a model node with a logo is visually identical in size to every
 * other node. Without the frame the raw logo fills the whole ECharts symbol box
 * (~2.3× the glyph area) and drops the border — making e.g. the Anthropic mark
 * look oversized next to its neighbours. The logo is embedded via <image> in the
 * same 24×24 inset region as the icons, preserveAspectRatio-contained.
 */
function getModelLogoDataUrl(
  logoUrl: string,
  borderColor: string,
  marks: NodeSymbolMarks = {},
): string {
  // The disc is always white and the glyph colours match the chip icons' light variant.
  const badge = marks.badge ? incidentBadgeSvg(marks.badge, "#ffffff", "#374151") : "";
  const cacheKey = `${logoUrl}\u0000${borderColor}\u0000${badge}`;
  const cached = modelLogoDataUrlCache.get(cacheKey);
  if (cached !== undefined) return cached;
  // Brand marks are drawn on a WHITE inner disc regardless of theme: vendor
  // logos are authored for a light ground (many are a dark/mono mark on
  // transparent), so on a dark node background they'd vanish. The white disc
  // guarantees contrast for every vendor, light or dark theme.
  // The logo fills a 34×34 region centered in the 56 box (was 20×20 — too
  // small next to the stroked chip icons), clipped to the disc so square PNGs
  // don't spill past the circle.
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${marks.badge ? BADGE_VIEW_BOX : "0 0 56 56"}">` +
    `<defs><clipPath id="c"><circle cx="28" cy="28" r="22"/></clipPath></defs>` +
    `<circle cx="28" cy="28" r="24" fill="#ffffff" stroke="${borderColor}" stroke-width="4"/>` +
    `<image href="${logoUrl}" x="11" y="11" width="34" height="34" ` +
    `preserveAspectRatio="xMidYMid meet" clip-path="url(#c)"/>` +
    badge +
    `</svg>`;
  return cacheSet(modelLogoDataUrlCache, cacheKey, svgToDataUrl(svg));
}

function getServiceIconSvg(
  name: string,
  isDark: boolean,
  borderColor: string,
  serviceType?: string | null,
  marks: NodeSymbolMarks = {},
): string {
  // Model nodes: prefer the provider's brand logo (OpenAI / Anthropic / Gemini
  // …) so the provider mix reads at a glance, composed into the same frame as
  // every other node. Falls through to the chip icon for unknown models.
  if (serviceType === "model") {
    // Always the light-ground logo variant: the frame draws it on a white disc
    // (see getModelLogoDataUrl), so the mark designed for light backgrounds is
    // the correct one regardless of the app theme.
    const vendorLogo = resolveModelVendorLogo(name, false);
    if (vendorLogo) {
      return `image://${getModelLogoDataUrl(vendorLogo, borderColor, marks)}`;
    }
  }
  const t = serviceType ?? "";
  // Graph nodes carry no real-service flag: an empty type or "service" (a collapsed service group) is instrumented.
  const kind = classifyEntity(t === "" || t === "service", t);
  const isInferredDependency = ["datastore", "queue", "external", "rpc"].includes(kind);
  return `image://${getServiceIconDataUrl(name, isDark, borderColor, serviceType, isInferredDependency, marks)}`;
}

// The count and highest severity of a node's incidents, as a pill over the disc's top-right edge.
function incidentBadgeSvg(badge: NodeBadge, bgColor: string, textColor: string): string {
  const fill = cssToken(`--color-priority-${badge.severity.toLowerCase()}`, "#dc2626");
  const onFill = cssToken("--color-text-inverse", "#ffffff");
  const font = `font-family="sans-serif" font-weight="700" text-anchor="middle"`;
  // A count past the cap reads as a cap marker, never as a smaller number.
  const capped = badge.count > INCIDENT_BADGE_CAP;
  const count = capped ? `${INCIDENT_BADGE_CAP}+` : String(badge.count);
  return (
    `<rect x="24" y="-12" width="32" height="20" rx="10" fill="${fill}" stroke="${bgColor}" stroke-width="2"/>` +
    `<text x="37.5" y="2.5" font-size="12" ${font} fill="${onFill}">${badge.severity}</text>` +
    `<circle cx="60" cy="-4" r="8.5" fill="${textColor}" stroke="${bgColor}" stroke-width="2"/>` +
    `<text x="60" y="${capped ? 2 : -0.3}" font-size="${capped ? 8 : 10.5}" ${font} fill="${bgColor}">${count}</text>`
  );
}

const round2 = (value: number) => Math.round(value * 100) / 100 || 0;

// A fold's members as one ring split into an arc per ring tier, with their count in the middle.
function foldSymbolDataUrl(
  health: Record<FoldTier, number>,
  count: number,
  isDark: boolean,
  colorOf: (tier: FoldTier) => string,
): string {
  const bg = isDark ? "#1a1f2e" : "#ffffff";
  const ink = isDark ? "#e4e7eb" : "#374151";
  const tiers = FOLD_TIERS.filter((tier) => health[tier] > 0);
  const colors = tiers.map(colorOf);
  const text = count > INCIDENT_BADGE_CAP ? `${INCIDENT_BADGE_CAP}+` : String(count);
  const cacheKey = `fold\u0000${isDark}\u0000${tiers.map((tier, i) => `${tier}:${health[tier]}:${colors[i]}`)}\u0000${text}`;
  const cached = iconDataUrlCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const total = tiers.reduce((sum, tier) => sum + health[tier], 0) || 1;
  // Arcs run clockwise from the top on a 100-unit path, a short gap apart when there are several.
  const gap = tiers.length > 1 ? 4 : 0;
  let start = 0;
  const arcs = tiers
    .map((tier, i) => {
      const share = (health[tier] / total) * 100;
      const dash = round2(Math.max(share - gap, 1));
      const arc =
        `<circle cx="28" cy="28" r="24" fill="none" stroke="${colors[i]}" stroke-width="4" ` +
        `pathLength="100" stroke-dasharray="${dash} ${round2(100 - dash)}" ` +
        `stroke-dashoffset="${round2(-start)}" transform="rotate(-90 28 28)"/>`;
      start += share;
      return arc;
    })
    .join("");
  const long = text.length > 2;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 56 56">` +
    `<circle cx="28" cy="28" r="24" fill="${bg}"/>` +
    arcs +
    `<text x="28" y="${long ? 33 : 35}" font-size="${long ? 15 : 20}" font-family="sans-serif" ` +
    `font-weight="700" text-anchor="middle" fill="${ink}">${text}</text>` +
    `</svg>`;
  return cacheSet(iconDataUrlCache, cacheKey, svgToDataUrl(svg));
}

const foldTooltipHtml = (tip: FoldTooltip): string =>
  [
    `<strong>${escapeHtml(tip.title)}</strong>`,
    tip.tiers.map(escapeHtml).join(" · "),
    escapeHtml(tip.connects),
    escapeHtml(tip.hint),
  ].join("<br/>");

/**
 * Returns a `data:image/svg+xml;base64,...` URL for a span's technology icon
 * (e.g. db_system, messaging_system, rpc_system) by running the value through
 * SERVICE_ICON_RULES. Unlike getServiceIconDataUrl, this renders a bare 24×24
 * icon with no circular border — suitable for small inline span badges.
 * Returns null when no rule matches (i.e. no specific tech is identifiable).
 */
export function getSpanTechIconDataUrl(name: string, isDark: boolean): string | null {
  const iconColor = isDark ? "#e4e7eb" : "#374151";
  const n = (name || "").toLowerCase().replace(/[-_]/g, " ");
  const matched = SERVICE_ICON_RULES.find(({ regex }) => regex.test(n));
  if (!matched) return null;

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" ` +
    `stroke="${iconColor}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">` +
    matched.svg +
    `</svg>`;

  return `data:image/svg+xml;base64,${btoa(encodeURIComponent(svg).replace(/%([0-9A-F]{2})/g, (_, p1) => String.fromCharCode(parseInt(p1, 16))))}`;
}

// ─────────────────────────────────────────────────────────────────────────────

/** The largest node a graph draws without a badge or an agent halo. */
export const MAX_NETWORK_NODE_SYMBOL_SIZE = TREE_NODE_SYMBOL_SIZE;
/** A badged node's disc; at the plain size the badge text drops below legibility. */
const BADGED_NODE_SYMBOL_SIZE = 48;
/** Call edges stay a thin line beside a tree-sized node, as in the tree view. */
export const NETWORK_EDGE_WIDTH = 2;
/** Entity edges (runs on, served by) carry no calls. */
export const INFRA_EDGE_WIDTH = 1;
export const INFRA_ARROW_SIZE = 7;
/** Call edges away from every incident fade in incident views; incident edges keep full weight. */
export const QUIET_EDGE_OPACITY = 0.25;
export const restingEdgeOpacity = (
  badges: ReadonlyMap<string, unknown> | undefined,
  from: string | null,
  to: string,
) =>
  badges?.size && !(from != null && badges.has(from)) && !badges.has(to) ? QUIET_EDGE_OPACITY : 0.6;
// A label below its node takes its offset and one line; the gap before the next row is the tree view's.
const NETWORK_LABEL_DISTANCE = 6;
const NETWORK_LABEL_LINE = Math.round(TREE_LABEL_FONT_SIZE * 1.35);
const NETWORK_ROW_GAP = 6;
// Tree View's "N req" line under the name, a size smaller.
const REQUEST_LINE_SCALE = 0.83;
const NETWORK_REQUEST_LINE = Math.round(TREE_LABEL_FONT_SIZE * REQUEST_LINE_SCALE * 1.35);
// Clear space between a layered label and the next column; a label beside its node keeps a few letters.
const LABEL_COLUMN_GAP = 8;
const MIN_LABEL_WIDTH = 24;
// A side label's two lines, and the most of the rank axis the labels on one side may take.
const SIDE_LABEL_LINES = NETWORK_LABEL_LINE + NETWORK_REQUEST_LINE;
const SIDE_LABEL_SHARE = 0.2;
// A bold glyph runs wider than the 0.6 em layout estimate, so a cut name budgets more per character.
const CUT_CHAR_WIDTH = 0.65;
// The tree view's floors: below them a node or its name stops reading at all.
const MIN_NETWORK_NODE_SYMBOL_SIZE = 8;
const MIN_NETWORK_LABEL_FONT_SIZE = 7;
/** A highlighted agent's disc against its neighbours'. */
const AGENT_DISC_SCALE = 1.3;

// Leaves and spines share a kind, so `columnKindOf` splits them for the two columns after the hosts.
const ENTITY_COLUMNS: readonly (readonly string[])[] = [
  ["workload"],
  ["pod"],
  ["k8s_node", "host", "managed_db"],
  ["net_edge"],
  ["net_core"],
];

const columnKindOf = (e: { service_type?: string; entity?: { edge?: boolean } }) =>
  e.service_type === "net_device" ? (e.entity?.edge ? "net_edge" : "net_core") : e.service_type;

const HOST_COLUMN = ENTITY_COLUMNS.findIndex((kinds) => kinds.includes("host"));

function entityColumnRanks(
  entities: { id: string; service_type?: string; entity?: { edge?: boolean } }[],
): Map<string, number> {
  const column = (e: (typeof entities)[number]) => {
    const at = ENTITY_COLUMNS.findIndex((kinds) => kinds.includes(columnKindOf(e) ?? ""));
    return at < 0 ? HOST_COLUMN : at;
  };
  const used = [...new Set(entities.map(column))].sort((a, b) => a - b);
  return new Map(entities.map((e) => [e.id, used.indexOf(column(e)) + 1]));
}

/**
 * Convert service graph data to ECharts Graph format (force-directed network)
 */
export const convertServiceGraphToNetwork = (
  graphData: { nodes: any[]; edges: any[] },
  layoutType: string = "force",
  cachedPositions?: Map<string, { x: number; y: number }>,
  isDarkMode: boolean = true,
  selectedNodeId?: string,
  canvasWidth: number = 1200,
  canvasHeight: number = 700,
  // Agent accent treatment (tint/size/ping) — Agent Graph page only.
  agentHighlight: boolean = false,
  overlay: NetworkOverlay = {},
  // Wider than the canvas when the layout takes only the chart's left part, beside a side panel.
  chartWidth: number = canvasWidth,
  tree?: TreeLayout,
) => {
  // 'force' is organic; 'layered' is directed, dependencies pinned as terminal leaves.
  const normalizedLayoutType = layoutType === "layered" ? "layered" : "force";
  const vertical = tree?.orientation === "vertical";
  // A canvas shorter than twice its overlays still lays its tree out in the upper half.
  const layoutHeight = canvasHeight - Math.min(tree?.bottomInset ?? 0, canvasHeight / 2);
  // Ranks run along the first span and a rank's nodes spread across the second.
  const rankSpan = vertical ? layoutHeight : canvasWidth;
  const rowSpan = vertical ? canvasWidth : layoutHeight;

  if (layoutType !== "force" && layoutType !== "layered") {
    console.warn(
      `[convertServiceGraphToNetwork] Invalid layout '${layoutType}' for graph view, defaulting to 'force'`,
    );
  }

  // Build node metrics map using each node's own data from backend (authoritative source)
  const nodeMetrics = new Map<string, { requests: number; errors: number; connections: number }>();

  // Initialize metrics for all nodes using their own backend data
  graphData.nodes.forEach((node: any) => {
    nodeMetrics.set(node.id, {
      requests: node.requests || 0,
      errors: node.errors || 0,
      connections: 0, // Will be updated below
    });
  });

  // Count connections for each node
  graphData.edges.forEach((edge: any) => {
    const fromMetrics = nodeMetrics.get(edge.from);
    const toMetrics = nodeMetrics.get(edge.to);

    if (fromMetrics) {
      fromMetrics.connections += 1;
    }
    if (toMetrics) {
      toMetrics.connections += 1;
    }
  });

  // Validate that all nodes have valid IDs
  const validNodes = graphData.nodes.filter((node: any) => {
    if (!node || !node.id) {
      console.warn("[convertServiceGraphToNetwork] Skipping node with invalid ID:", node);
      return false;
    }
    return true;
  });

  // Layered ranks: rank 0 = no inbound edge; rank = 1 + max(pred ranks).
  // The `seen` guard breaks cycles.
  const rank = new Map<string, number>();
  // Pinning below assigns the last graph column and entities take the next, so this count tracks the last.
  let layeredMaxRank = 1;
  // Entities hang off the graph's nodes, so they take a column of their own after the last one.
  const entityIds = new Set<string>(validNodes.filter((n: any) => n.entity).map((n: any) => n.id));
  if (normalizedLayoutType === "layered") {
    const preds = new Map<string, string[]>();
    validNodes.forEach((n: any) => preds.set(n.id, []));
    // Tree View ranks from its entries: a call back up a chain would otherwise rank its caller first.
    const back = tree ? backEdgeKeys(validNodes, graphData.edges) : new Set<string>();
    graphData.edges.forEach((e: any) => {
      // Skip the entry edge (from == null): it is not a real predecessor, and
      // counting it would push the true root (the app) to rank 1+, cascading a
      // wrong depth onto the whole chain.
      if (e.from != null && e.from !== e.to && preds.has(e.to) && !back.has(`${e.from}|||${e.to}`))
        preds.get(e.to)!.push(e.from);
    });
    const visit = (id: string, seen: Set<string>): number => {
      if (rank.has(id)) return rank.get(id)!;
      if (seen.has(id)) return 0; // cycle guard
      seen.add(id);
      const ps = preds.get(id) || [];
      const r = ps.length ? 1 + Math.max(...ps.map((p) => visit(p, seen))) : 0;
      rank.set(id, r);
      return r;
    };
    validNodes.forEach((n: any) => {
      if (!entityIds.has(n.id)) visit(n.id, new Set());
    });
    // Pin genuine terminal dependencies (databases, queues, external services
    // with no downstream) to the max rank so they line up as a clean right-hand
    // leaf column. A node is terminal iff it has NO outgoing edge. We must NOT
    // pin by "has a service_type" — the root app and agents also carry a
    // service_type, and pinning them flattened the service→agent→model chain,
    // dropping a model like gpt-4o into the agent's own column so its edge
    // looked like it came from the parent app. Out-degree is the right signal:
    // agents/services that call downstream keep their real BFS depth.
    const hasOutgoing = new Set<string>();
    graphData.edges.forEach((e: any) => {
      if (e.from != null && !entityIds.has(e.to)) hasOutgoing.add(e.from);
    });
    const maxRank = Math.max(0, ...Array.from(rank.values()));
    layeredMaxRank = Math.max(1, maxRank);
    // Tree View keeps a leaf beside its caller: pinned, a shallow caller's leaves crowd the last rank
    // and its edges cross the canvas. Pinning only moves leaves into maxRank, so the max stays put.
    validNodes.forEach((n: any) => {
      if (!tree && n.service_type && !entityIds.has(n.id) && !hasOutgoing.has(n.id)) {
        rank.set(n.id, maxRank); // terminal (leaf) inferred dependency
      }
    });
    const entityRanks = entityColumnRanks(validNodes.filter((n: any) => n.entity));
    if (entityRanks.size) {
      entityRanks.forEach((offset, id) => rank.set(id, maxRank + offset));
      layeredMaxRank = Math.max(1, maxRank + Math.max(...entityRanks.values()));
    }
  }

  // Vertical slot per node within its rank column, so same-rank nodes don't
  // stack. rankMembers[rank] = ordered node ids; ySlot maps id → index.
  const ySlot = new Map<string, number>();
  const rankSize = new Map<number, number>();
  // A horizontal tree labels every node on its right, its rows set apart by the tidy tree's slots.
  const sideTree = normalizedLayoutType === "layered" && !!tree && !vertical;
  let lastRank = 0;
  if (sideTree)
    validNodes.forEach((n: any) => (lastRank = Math.max(lastRank, rank.get(n.id) ?? 0)));
  // Tree View spaces every rank by one slot pitch: its leaves take a slot each, parents sit between.
  let treeSlots = 0;
  const rowSymbol = new Map<number, number>();
  const labelRoom = NETWORK_LABEL_DISTANCE + NETWORK_LABEL_LINE + (tree ? NETWORK_REQUEST_LINE : 0);
  // The layered graph is drawn 1:1, so a column's row gap is its pixel pitch; when the tallest
  // packs rows tighter than a node, its label and a gap, nodes and labels shrink to fit.
  let rowFit = 1;
  let tightRow = { pitch: Infinity, symbol: 1 };
  if (normalizedLayoutType === "layered") {
    validNodes.forEach((n: any) => {
      const r = rank.get(n.id) ?? 0;
      rankSize.set(r, (rankSize.get(r) ?? 0) + 1);
      const agent = n.service_type === "agent" && agentHighlight;
      const size = networkSymbolSize(!!overlay.badges?.has(n.id), agent, 1);
      rowSymbol.set(r, Math.max(rowSymbol.get(r) ?? 0, size));
    });
    if (tree) {
      const tidy = tidyTreeSlots(validNodes, graphData.edges, rank);
      tidy.slot.forEach((slot, id) => ySlot.set(id, slot));
      treeSlots = tidy.count;
      const symbol = Math.max(1, ...rowSymbol.values());
      // A side label sits level with its node; a label below it takes room in its rank's band instead.
      const rowNeed = (vertical ? symbol : Math.max(symbol, SIDE_LABEL_LINES)) + NETWORK_ROW_GAP;
      // The outer nodes keep room for their self loops, on both sides of each axis.
      const pad = 2 * TREE_LOOP_REACH;
      const bandFit =
        (rankSpan - pad) / (layeredMaxRank + 1) / (symbol + labelRoom + NETWORK_ROW_GAP);
      const slotFit = (rowSpan - pad) / Math.max(1, treeSlots) / rowNeed;
      rowFit = Math.min(1, slotFit, vertical ? bandFit : 1);
    } else {
      const members = new Map<number, string[]>();
      validNodes.forEach((n: any) => {
        const r = rank.get(n.id) ?? 0;
        if (!members.has(r)) members.set(r, []);
        members.get(r)!.push(n.id);
      });
      members.forEach((ids) => ids.forEach((id, slot) => ySlot.set(id, slot)));
      rankSize.forEach((count, r) => {
        if (count < 2) return;
        const need = (rowSymbol.get(r) ?? 0) + labelRoom + NETWORK_ROW_GAP;
        const pitch = rowSpan / (count + 1);
        if (pitch / need < rowFit) {
          rowFit = pitch / need;
          tightRow = { pitch, symbol: rowSymbol.get(r) ?? 1 };
        }
      });
    }
  }

  const labelFontSize = Math.max(
    MIN_NETWORK_LABEL_FONT_SIZE,
    Math.floor(TREE_LABEL_FONT_SIZE * rowFit),
  );
  // A fitted label keeps its size on hover, where the larger font would reach the next row.
  const emphasisFontSize = rowFit < 1 ? labelFontSize : 13;
  const labelDistance = Math.max(3, Math.floor(NETWORK_LABEL_DISTANCE * rowFit));
  // Tree View's floor leaves room for the count line under every name.
  const showRequests = !!tree;
  const requestFontSize = Math.max(6, Math.round(labelFontSize * REQUEST_LINE_SCALE));
  const labelLines = Math.ceil(labelFontSize * 1.35) + (showRequests ? requestFontSize * 1.35 : 0);
  // The label's floors can outgrow its share of a tight row, so the node takes what they leave.
  const labelBelow = labelDistance + labelLines + NETWORK_ROW_GAP * rowFit;
  const symbolFit = tree
    ? rowFit
    : Math.min(rowFit, (tightRow.pitch - labelBelow) / tightRow.symbol);
  // Tree View always fits the canvas, as its outer nodes and labels stay on it at the size floors too.
  const treeSymbol = Math.max(
    1,
    ...(tree ? validNodes : []).map((n: any) =>
      networkSymbolSize(
        !!overlay.badges?.has(n.id),
        n.service_type === "agent" && agentHighlight,
        symbolFit,
      ),
    ),
  );
  const rowHalf = (vertical ? treeSymbol : Math.max(treeSymbol, labelLines)) / 2;
  // A self loop reaches past its disc, so the outer rows keep it on the canvas.
  const looped = treeSymbol / 2 + TREE_LOOP_REACH;
  const rowEdge = Math.max(rowHalf, looped);
  const acrossSlots = fittedSlots(rowSpan, treeSlots, rowEdge, rowEdge, 0, treeSymbol);
  // A vertical rank centres its node and the label below it in its band.
  const bands = fittedSlots(
    rankSpan,
    layeredMaxRank + 1,
    looped,
    treeSymbol / 2 + labelBelow,
    labelBelow / 2,
    treeSymbol,
  );
  // A side label runs to the canvas edge, or to the zoom controls where its row reaches down to them.
  const zoom = tree?.zoomControls;
  const labelEnd = (y: number) =>
    (zoom && y + rowHalf > zoom.top ? Math.min(rankSpan, zoom.left) : rankSpan) - LABEL_COLUMN_GAP;
  const labelLineWidth = (name: string, requests: number) => {
    const count = gt("traces.graphTooltip.requestCount", { count: formatNumber(requests) });
    const widest = Math.max(
      name.length * labelFontSize,
      showRequests ? String(count).length * requestFontSize : 0,
    );
    return widest * LABEL_CHAR_WIDTH;
  };
  const treeColumns = sideTree
    ? treeRankColumns({
        validNodes,
        rank,
        lastRank,
        rowSymbol,
        rankSpan,
        symbolFit,
        labelDistance,
        first: looped,
        endOf: (n: any) => labelEnd(acrossSlots.at(ySlot.get(n.id) ?? 0)),
        lineWidth: (n: any) =>
          labelLineWidth(String(n.label || n.id), nodeMetrics.get(n.id)?.requests ?? 0),
      })
    : null;

  const borderColorFor = borderColorResolver(isDarkMode);
  const noTierRing = cssToken("--color-border-strong", "#9ca3af");
  const nodes = validNodes.map((node: any) => {
    const metrics = nodeMetrics.get(node.id) || {
      requests: 0,
      errors: 0,
      connections: 0,
    };
    const errorRate = metrics.requests > 0 ? (metrics.errors / metrics.requests) * 100 : 0;

    const borderColor = node.entity
      ? entityRing(node.entity.state, borderColorFor, noTierRing)
      : node.no_traffic
        ? noTierRing
        : borderColorFor(serviceHealthFromErrorRate(errorRate));
    const badge = overlay.badges?.get(node.id) ?? null;
    const badgeNote = badge
      ? `<br/>${gt("alerts.incidents.map.badgeTooltip", { count: badge.count, severity: badge.severity }, badge.count)}`
      : "";
    // A no-traffic node's numbers are zero placeholders, so only the reason shows.
    const metricLines = () =>
      node.no_traffic
        ? gt("serviceVersions.catalog.healthNoTraffic")
        : `${gt("traces.graphTooltip.requests", { value: formatNumber(metrics.requests) })}<br/>
          ${gt("traces.graphTooltip.errors", { value: formatNumber(metrics.errors) })}<br/>
          ${gt("traces.graphTooltip.errorRate", { value: errorRate.toFixed(2) })}`;

    // Agent accent treatment (tint/size/ping) applies only when the Agent
    // Graph page asks for it; elsewhere an un-highlighted agent renders like any
    // other node — downgrade its kind to null so the icon builder skips the
    // accent (passing raw "agent" would re-trigger it).
    const isAgentNode = node.service_type === "agent" && agentHighlight;
    const iconServiceType =
      node.service_type === "agent" && !agentHighlight ? null : node.service_type;

    const symbolSize = networkSymbolSize(!!badge, isAgentNode, symbolFit);

    // SVG symbol: circle with health-colored border + service-type icon
    const iconDataUrl = node.member_health
      ? `image://${foldSymbolDataUrl(
          node.member_health,
          node.member_count ?? 0,
          isDarkMode,
          (tier) => (tier === "no_traffic" ? noTierRing : borderColorFor(tier)),
        )}`
      : getServiceIconSvg(node.id, isDarkMode, borderColor, iconServiceType, {
          badge,
          entity: node.entity ? { suspect: !!node.entity.suspect } : undefined,
        });

    // Use cached position if available
    const cachedPos = cachedPositions?.get(node.id);
    const nodeData: any = {
      id: node.id,
      name: node.label || node.id,
      // Carry group identity so the click handler can detect collapsed nodes.
      is_group: node.is_group,
      ...(node.entity ? { is_entity: true } : {}),
      service_type: node.service_type,
      value: metrics.requests,
      errors: metrics.errors,
      symbol: iconDataUrl,
      symbolSize,
      // itemStyle opacity is needed for emphasis.focus adjacency dimming to work
      // on images. Agents no longer carry a static indigo glow — their emphasis
      // is the animated radar-ping halo baked into the symbol (highlight mode).
      itemStyle: { opacity: 1 },
      label: { show: true },
      emphasis: {
        scale: true,
        scaleSize: 1.12,
        label: {
          show: true,
          fontWeight: "bold",
          fontSize: emphasisFontSize,
        },
      },
      select: {
        label: {
          show: true,
          fontWeight: "bold",
        },
      },
      tooltip: {
        formatter: node.fold_tooltip
          ? foldTooltipHtml(node.fold_tooltip)
          : node.entity
            ? entityTooltipHtml(node.entity, badgeNote)
            : `
          <strong>${escapeHtml(node.label || node.id)}</strong><br/>
          ${metricLines()}${badgeNote}
        `,
      },
    };

    // If we have cached positions, use them and set fixed: true
    if (cachedPos) {
      nodeData.x = cachedPos.x;
      nodeData.y = cachedPos.y;
      nodeData.fixed = true;
    } else if (normalizedLayoutType === "layered" && tree) {
      const r = rank.get(node.id) ?? 0;
      const along = treeColumns ? treeColumns.along(r) : bands.at(r);
      const across = acrossSlots.at(ySlot.get(node.id) ?? 0);
      nodeData.x = vertical ? across : along;
      nodeData.y = vertical ? along : across;
      nodeData.fixed = true;
    } else if (normalizedLayoutType === "layered") {
      const r = rank.get(node.id) ?? 0;
      nodeData.x = (rankSpan / (layeredMaxRank + 1)) * (r + 0.5);
      nodeData.y = (rowSpan / ((rankSize.get(r) ?? 1) + 1)) * ((ySlot.get(node.id) ?? 0) + 1);
      nodeData.fixed = true;
    } else {
      nodeData.fixed = false;
    }

    return nodeData;
  });

  // Create a set of valid node IDs for edge validation
  const validNodeIds = new Set(nodes.map((n: any) => n.id));

  // Prepare edges with arrows showing flow direction
  // Filter out any invalid edges and ensure all required fields are present
  const edgeMap = new Map<string, any>(); // Deduplicate edges by source-target pair

  graphData.edges.forEach((edge: any) => {
    // Validate edge structure and node references
    if (!edge || !edge.from || !edge.to) {
      // Entry edges (from == null) are expected on every load; only warn for malformed ones.
      if (!edge || edge.from != null || !edge.to)
        console.warn("[convertServiceGraphToNetwork] Skipping edge with missing from/to:", edge);
      return;
    }

    if (!validNodeIds.has(edge.from)) {
      console.warn(
        "[convertServiceGraphToNetwork] Skipping edge - source node not found:",
        edge.from,
      );
      return;
    }

    if (!validNodeIds.has(edge.to)) {
      console.warn(
        "[convertServiceGraphToNetwork] Skipping edge - target node not found:",
        edge.to,
      );
      return;
    }

    // Create unique key for deduplication
    const edgeKey = `${edge.from}|||${edge.to}`;

    // If duplicate, keep the one with more requests
    if (edgeMap.has(edgeKey)) {
      const existing = edgeMap.get(edgeKey);
      if ((edge.total_requests || 0) > (existing.total_requests || 0)) {
        edgeMap.set(edgeKey, edge);
      }
    } else {
      edgeMap.set(edgeKey, edge);
    }
  });

  const placed = new Map<string, any>(tree ? nodes.map((n: any) => [n.id, n]) : []);
  const edgeColor = isDarkMode ? "#4a5568" : "#b0b7c3";
  const treeEdges: TreeEdgeDatum[] = [];
  const treeFrame = tree && {
    vertical,
    canvas: [canvasWidth, layoutHeight] as const,
    pitch: acrossSlots.pitch,
  };
  const edges = Array.from(edgeMap.values()).map((edge: any) => {
    // ECharts bows a link to one side of its own direction, so one sign parts a two-way pair.
    const curveness = edgeMap.has(`${edge.to}|||${edge.from}`) ? 0.2 : 0;

    const flow = edge.edge_kind === "flow";
    const cabled = edge.edge_kind === "cabled";
    const still = flow ? { cap: STILL_EDGE_CAP } : {};
    const color = cabled && edge.down > 0 ? borderColorFor("critical") : edgeColor;
    // A cable inside one column would run straight through the devices between its ends.
    const sameColumn = cabled && rank.has(edge.from) && rank.get(edge.from) === rank.get(edge.to);
    // A straight line across a skipped rank runs through that rank's nodes, reading as their call.
    const skips =
      !!edge.edge_kind &&
      (sameColumn || Math.abs((rank.get(edge.to) ?? 0) - (rank.get(edge.from) ?? 0)) > 1);
    const width = edge.edge_kind ? INFRA_EDGE_WIDTH : NETWORK_EDGE_WIDTH;
    const opacity = restingEdgeOpacity(overlay.badges, edge.from, edge.to);
    if (treeFrame) {
      // The curves are Tree View's only structure, so they rest at full strength unless an incident quietens them.
      const resting = opacity === QUIET_EDGE_OPACITY ? opacity : 1;
      const look = { width, opacity: resting, flow, call: !edge.edge_kind };
      const [from, to] = [placed.get(edge.from), placed.get(edge.to)];
      treeEdges.push(treeEdgeDatum(edge, from, to, treeFrame, look));
      return null;
    }
    return {
      source: edge.from,
      target: edge.to,
      value: edge.total_requests || 0,
      // Edge tooltips are handled by the mini chart overlay — disable ECharts native tooltip
      tooltip: { show: false },
      ...(cabled ? { cables: edge.cables, down: edge.down } : {}),
      symbol: flow || cabled ? ["none", "none"] : ["none", "arrow"],
      symbolSize: [0, edge.edge_kind ? INFRA_ARROW_SIZE : 10],
      lineStyle: {
        width,
        color,
        curveness: flow || skips ? INFRA_CURVENESS : curveness,
        type: flow ? "dashed" : "solid",
        opacity,
        ...still,
      },
      label: {
        show: false,
      },
      // An edge hover lights only the edge: links would inherit the series' adjacency fade.
      emphasis: {
        focus: "none",
        lineStyle: {
          type: flow ? "dashed" : "solid",
          width,
          opacity: 1,
          color,
          ...still,
        },
      },
    };
  });
  const links = [
    ...edges.filter((link) => link !== null),
    ...incidentLinkOptions(overlay.incidentLinks ?? [], validNodeIds),
  ];

  // Determine if we should use force layout or fixed positions
  const hasPositions = cachedPositions && cachedPositions.size > 0;

  // Compute hierarchical layout when no cached positions exist.
  // Columns = call depth from root services; rows = nodes within each column.
  // Positions are mapped directly to canvas pixels so nodes fill the full space.
  if (normalizedLayoutType === "force" && !hasPositions) {
    const positions = computeForceLayoutMemo(nodes, graphData.edges, canvasWidth, canvasHeight);
    nodes.forEach((node: any) => {
      const pos = positions.get(node.id);
      if (pos) {
        node.x = pos.x;
        node.y = pos.y;
        node.fixed = true;
      }
    });
  }

  // Set per-node label position based on x/y to avoid canvas edge clipping.
  // Must include all styling props since per-node label does not fully inherit series-level label.
  const columnWidth = canvasWidth / (layeredMaxRank + 1);
  const columnSymbol = new Map<number, number>();
  nodes.forEach((node: any) => {
    const r = rank.get(node.id) ?? 0;
    columnSymbol.set(r, Math.max(columnSymbol.get(r) ?? 0, node.symbolSize));
  });
  const baseLabelStyle = {
    show: true,
    distance: labelDistance,
    fontSize: labelFontSize,
    fontWeight: 600,
    color: isDarkMode ? "#e4e7eb" : "#374151",
    textBorderColor: isDarkMode ? "rgba(0,0,0,0.85)" : "rgba(255,255,255,0.95)",
    textBorderWidth: 3,
  };
  const requestLineStyle = {
    requests: {
      fontSize: requestFontSize,
      fontWeight: "normal",
      color: cssToken("--color-text-secondary", isDarkMode ? "#9ca3af" : "#6b7280"),
    },
  };
  // Curves cross Tree View's labels, so a halo in the canvas colour keeps the text whole.
  const treeHalo = tree && cssToken("--color-surface-subtle", baseLabelStyle.textBorderColor);
  const treeLabelBoxes =
    normalizedLayoutType !== "layered" || !tree
      ? null
      : vertical
        ? belowLabelBoxes(nodes, (n) => labelLineWidth(n.name, n.value), rowSpan)
        : sideLabelBoxes(nodes, labelLines, labelDistance, (n) => labelEnd(n.y));
  nodes.forEach((node: any) => {
    const x = node.x ?? 0;
    const y = node.y ?? 0;
    const position = forceLabelBelow(x, y, canvasWidth, canvasHeight) ? "bottom" : "right";
    node.label = { ...baseLabelStyle, position };
    if (showRequests) {
      node.label.rich = requestLineStyle;
      // Read on every render, so the count line is translated once here.
      node.countLine = gt("traces.graphTooltip.requestCount", { count: formatNumber(node.value) });
    }
    if (normalizedLayoutType === "layered" && tree) {
      const box = treeLabelBoxes?.get(node.id) ?? { width: MIN_LABEL_WIDTH, offset: 0 };
      node.label.position = vertical ? "bottom" : "right";
      node.label.overflow = "truncate";
      node.label.width = box.width;
      if (box.offset) node.label.offset = [box.offset, 0];
      node.label.textBorderColor = treeHalo;
    } else if (normalizedLayoutType === "layered") {
      // A narrow canvas, such as a focus view beside its panel, runs long names into the next column:
      // a label beside its node stops short of that column's largest disc, or moves below its node.
      const next = (columnSymbol.get((rank.get(node.id) ?? 0) + 1) ?? 0) / 2;
      const beside = columnWidth - node.symbolSize / 2 - baseLabelStyle.distance - next;
      if (beside - LABEL_COLUMN_GAP < MIN_LABEL_WIDTH) node.label.position = "bottom";
      const room = node.label.position === "right" ? beside : columnWidth;
      node.label.width = Math.max(MIN_LABEL_WIDTH, room - LABEL_COLUMN_GAP);
      node.label.overflow = "truncate";
    }
  });
  if (normalizedLayoutType === "layered" && tree)
    cutTreeLabels(nodes, (n) => rank.get(n.id) ?? 0, labelFontSize);

  // Use "none" layout when we have fixed positions (D3-force computed or cached)
  const layoutMode = "none";
  // Typed loose, so readers of the graph series' fields need not narrow past this one.
  const treeCurveSeries: any[] = tree
    ? [
        {
          id: TREE_EDGE_SERIES_ID,
          type: "custom",
          coordinateSystem: "none",
          // Under the graph series, so nodes and labels cover the curves' ends.
          z: 1,
          tooltip: { show: false },
          renderItem: treeEdgeRenderer(edgeColor),
          data: treeEdges,
        },
      ]
    : [];

  const options = {
    backgroundColor: "transparent", // Make chart background transparent
    tooltip: {
      trigger: "item",
      triggerOn: "mousemove",
      hideDelay: 0, // Hide immediately when mouse leaves
      enterable: false, // Prevent mouse from entering tooltip
      backgroundColor: "rgba(50, 50, 50, 0.95)",
      borderColor: "#777",
      borderWidth: 1,
      textStyle: {
        color: "#fff",
      },
    },
    animation: false, // Disable animation to prevent position jumping
    animationDuration: 200,
    animationEasing: "cubicOut", // Smooth easing for hover effect
    series: [
      {
        type: "graph",
        layout: layoutMode,
        ...(normalizedLayoutType === "layered" ? oneToOneBox(nodes, chartWidth, canvasHeight) : {}),
        data: nodes,
        links,
        // Pan + bounded wheel-zoom (scaleLimit below tames the extremes).
        roam: true,
        // Nodes + labels scale 1:1 with zoom (default 0.6 makes them grow
        // sub-linearly, so zooming in spread the layout but barely enlarged the
        // nodes — they looked static). 1.0 = "focus in and everything gets
        // bigger", the expected map-like behaviour; bounded by scaleLimit.
        nodeScaleRatio: 1,
        draggable: false,
        // Tree View fades what is off a hovered node's whole path itself, so ECharts' adjacency stays off.
        focusNodeAdjacency: !tree,
        selectedMode: "single", // Enable single node selection
        scaleLimit: {
          min: 0.4,
          max: 3,
        },
        animationDurationUpdate: 200,
        animationEasingUpdate: "cubicOut",
        label: {
          show: true,
          // `{requests|…}` is an ECharts rich-text tag, not an i18n placeholder.
          formatter: (params: any) =>
            showRequests
              ? `${params.data.labelText ?? params.data.name}\n{requests|${params.data.countLine}}`
              : params.data.name,
        },
        emphasis: {
          focus: tree ? "none" : "adjacency",
          scale: true,
          scaleSize: 1.15,
          label: {
            show: true,
            fontSize: 13,
            fontWeight: "bold",
          },
          itemStyle: {
            shadowBlur: 20,
            shadowColor: isDarkMode ? "rgba(0, 0, 0, 0.5)" : "rgba(0, 0, 0, 0.3)",
          },
        },
        lineStyle: {
          type: "solid",
          opacity: 0.6,
        },
        edgeSymbol: ["none", "arrow"],
        edgeSymbolSize: [0, 15],
      },
      ...treeCurveSeries,
    ],
  };

  return { options };
};

/** The calls a depth-first walk from the entries finds pointing back up its own path, self calls
 * included; a cycle no entry reaches is walked from its first node in input order. */
function backEdgeKeys(
  nodes: readonly { id: string }[],
  edges: readonly { from: string | null; to: string }[],
): Set<string> {
  const ids = new Set(nodes.map((n) => n.id));
  const callees = new Map<string, string[]>();
  const called = new Set<string>();
  for (const { from, to } of edges) {
    if (from == null || !ids.has(from) || !ids.has(to)) continue;
    const list = callees.get(from);
    if (list) list.push(to);
    else callees.set(from, [to]);
    if (from !== to) called.add(to);
  }
  const open = new Set<string>();
  const done = new Set<string>();
  const back = new Set<string>();
  const walk = (id: string) => {
    open.add(id);
    for (const to of callees.get(id) ?? []) {
      if (open.has(to)) back.add(`${id}|||${to}`);
      else if (!done.has(to)) walk(to);
    }
    open.delete(id);
    done.add(id);
  };
  const order = [...nodes.filter((n) => !called.has(n.id)), ...nodes];
  order.forEach((n) => done.has(n.id) || walk(n.id));
  return back;
}

/** Tree View's rows: each node hangs under its caller a rank before it (most requests, then name),
 * and a tidy tree gives each leaf the next slot and centres each parent on its children. */
function tidyTreeSlots(
  nodes: readonly { id: string }[],
  edges: readonly { from: string | null; to: string; total_requests?: number }[],
  rank: ReadonlyMap<string, number>,
): { slot: Map<string, number>; count: number } {
  const rankOf = (id: string) => rank.get(id) ?? 0;
  const parent = new Map<string, { id: string; requests: number }>();
  for (const { from, to, total_requests } of edges) {
    // A parent a rank before its child keeps the forest acyclic; a cycle's lowest node is its root.
    if (from == null || !rank.has(from) || !rank.has(to) || rankOf(from) >= rankOf(to)) continue;
    const held = parent.get(to);
    const requests = total_requests ?? 0;
    const better =
      !held ||
      rankOf(from) > rankOf(held.id) ||
      (rankOf(from) === rankOf(held.id) &&
        (requests > held.requests || (requests === held.requests && from < held.id)));
    if (better) parent.set(to, { id: from, requests });
  }
  const children = new Map<string, string[]>();
  for (const { from, to } of edges) {
    if (from != null && parent.get(to)?.id === from && !children.get(from)?.includes(to))
      children.set(from, [...(children.get(from) ?? []), to]);
  }
  const slot = new Map<string, number>();
  let count = 0;
  const place = (id: string): number => {
    const kids = (children.get(id) ?? []).map(place);
    const at = kids.length ? (Math.min(...kids) + Math.max(...kids)) / 2 : count++;
    slot.set(id, at);
    return at;
  };
  nodes.filter((n) => rank.has(n.id) && !parent.has(n.id)).forEach((n) => place(n.id));
  return { slot, count };
}

const entityRing = (
  state: InfraState | undefined,
  colorFor: (tier: ServiceHealthStatus) => string,
  noTierRing: string,
): string =>
  state === "failing"
    ? colorFor("critical")
    : state === "warning"
      ? colorFor("warning")
      : state === "ok"
        ? colorFor("healthy")
        : noTierRing;

const providerLabel = (provider: string): I18nText =>
  raw(provider === "aws_rds" ? "AWS RDS" : provider);

const roleLabel = (role: string): I18nText =>
  role === "instance" || role === "cluster"
    ? gt(`alerts.incidents.map.infra.role.${role}`)
    : raw(role);

const CONTROLLER_KINDS = ["deployment", "statefulset", "daemonset", "job"] as const;

const controllerLabel = (controller: string): I18nText => {
  const kind = CONTROLLER_KINDS.find((k) => k === controller);
  return kind ? gt(`alerts.incidents.map.infra.controllerKind.${kind}`) : raw(controller);
};

const kubernetesPlaceLines = (entity: DrawnEntity): string[] =>
  [
    entity.cluster
      ? gt("alerts.incidents.map.infra.cluster", { value: raw(entity.cluster) })
      : null,
    entity.namespace
      ? gt("alerts.incidents.map.infra.namespace", { value: raw(entity.namespace) })
      : null,
    entity.controller
      ? gt("alerts.incidents.map.infra.controller", { kind: controllerLabel(entity.controller) })
      : null,
    entity.more
      ? gt(
          `alerts.incidents.map.infra.${entity.kind === "host" || entity.kind === "net_device" ? "moreNetwork" : "more"}`,
          { count: entity.more },
          entity.more,
        )
      : null,
  ].flatMap((line) => (line ? [escapeHtml(line)] : []));

/** "2 of 4 links down": the cable's ports that were down at some step, of all its ports. */
export const cableLinksText = (t: TranslateFn, cables: number, down: number): I18nText =>
  t("alerts.incidents.map.infra.cableDown", { down, cables }, cables);

// A device's reasons are machine strings; one this build does not know shows as sent.
const networkReasonText = (reason: string): I18nText => {
  const [name, value = ""] = reason.split(":");
  const [a, b] = value.split("/").map(Number);
  if (name === "seen_down_by" && Number.isInteger(a)) {
    return gt("alerts.incidents.map.infra.reason.seenDownBy", { count: a }, a);
  }
  if (name === "isolated" && !value) return gt("alerts.incidents.map.infra.reason.isolated");
  if (name === "cables_down" && Number.isInteger(a) && Number.isInteger(b)) {
    return cableLinksText(gt, b, a);
  }
  return raw(reason);
};

const networkLines = (entity: DrawnEntity): string[] =>
  [
    entity.chassis_id
      ? gt("alerts.incidents.map.infra.chassisId", { value: raw(entity.chassis_id) })
      : null,
    entity.address
      ? gt("alerts.incidents.map.infra.address", { value: raw(entity.address) })
      : null,
  ].flatMap((line) => (line ? [escapeHtml(line)] : []));

const entityTooltipHtml = (entity: DrawnEntity, badgeNote: string): string => {
  const lines = [`<strong>${escapeHtml(entity.label)}</strong>`];
  lines.push(escapeHtml(gt(`alerts.incidents.map.infra.kind.${entity.kind}`)));
  if (entity.kind === "managed_db") {
    lines.push(
      escapeHtml(
        gt("alerts.incidents.map.infra.managedDb", {
          provider: entity.provider ? providerLabel(entity.provider) : raw("—"),
          role: entity.role ? roleLabel(entity.role) : raw("—"),
          region: raw(entity.region ?? "—"),
        }),
      ),
    );
  }
  if (entity.kind === "net_device") lines.push(...networkLines(entity));
  lines.push(...kubernetesPlaceLines(entity));
  if (entity.state) {
    lines.push(escapeHtml(gt(`alerts.incidents.map.infra.state.${entity.state}`)));
  }
  if (entity.suspect) lines.push(escapeHtml(gt("alerts.incidents.map.infra.suspect")));
  const reasonText = entity.kind === "net_device" ? networkReasonText : raw;
  lines.push(...entity.reasons.map((reason) => escapeHtml(reasonText(reason))));
  if (entity.named.length) {
    lines.push(escapeHtml(gt("alerts.incidents.map.infra.namedBy")));
    lines.push(...entity.named.map((i) => `• ${escapeHtml(incidentTitle(gt, i))}`));
  }
  return lines.join("<br/>") + badgeNote;
};

// A badge or an agent's halo pads the disc's symbol box, to 84/56 and 104/56 of the disc.
const networkSymbolSize = (badged: boolean, agent: boolean, fit: number): number => {
  const disc = (size: number) => Math.max(MIN_NETWORK_NODE_SYMBOL_SIZE, Math.floor(size * fit));
  if (agent) return Math.round(disc(TREE_NODE_SYMBOL_SIZE * AGENT_DISC_SCALE) * (104 / 56));
  if (badged) return Math.round(disc(BADGED_NODE_SYMBOL_SIZE) * BADGE_SYMBOL_SCALE);
  return disc(TREE_NODE_SYMBOL_SIZE);
};

/** A horizontal tree's rank positions: gaps share the canvas by the labels to their left, as the
 * last rank's labels keep room after it, each up to its own end. */
const treeRankColumns = (tree: {
  validNodes: any[];
  rank: ReadonlyMap<string, number>;
  lastRank: number;
  rowSymbol: ReadonlyMap<number, number>;
  rankSpan: number;
  symbolFit: number;
  labelDistance: number;
  /** How far in the first rank's centre sits at least. */
  first: number;
  /** Where a node's label must stop on the rank axis. */
  endOf: (node: any) => number;
  lineWidth: (node: any) => number;
}) => {
  const { rank, lastRank, labelDistance } = tree;
  const inRank = (r: number) => tree.validNodes.filter((n: any) => (rank.get(n.id) ?? 0) === r);
  const lastNodes = inRank(lastRank);
  const cap = tree.rankSpan * SIDE_LABEL_SHARE;
  const width = (n: any) => Math.min(cap, tree.lineWidth(n));
  const widest = (r: number) => Math.max(0, ...inRank(r).map(width));
  const half = (r: number) =>
    Math.max(MIN_NETWORK_NODE_SYMBOL_SIZE, (tree.rowSymbol.get(r) ?? 0) * tree.symbolFit) / 2;
  const end = Math.min(...lastNodes.map((n: any) => tree.endOf(n) - width(n))) - labelDistance;
  const { first } = tree;
  if (lastRank === 0) {
    // One rank labels to the right only, its node and label centred together.
    return { along: () => Math.max(first, end / 2) };
  }
  const beside = (r: number) => half(r) + labelDistance + LABEL_COLUMN_GAP + half(r + 1);
  const needs = Array.from({ length: lastRank }, (_, r) => beside(r) + widest(r));
  const total = needs.reduce((sum, need) => sum + need, 0);
  const fixed = needs.reduce((sum, _need, r) => sum + beside(r), 0);
  // Too small a canvas still spaces the ranks by their nodes, so a forward call keeps its direction.
  const room = Math.max(fixed, end - half(lastRank) - first);
  // Too little room narrows the labels' share of each gap first, the space around the nodes last.
  const gaps =
    room >= total
      ? needs.map((need) => (need * room) / total)
      : needs.map((need, r) => beside(r) + ((need - beside(r)) * (room - fixed)) / (total - fixed));
  const starts = gaps.reduce((at, gap) => [...at, at[at.length - 1] + gap], [first]);
  return { along: (r: number) => starts[Math.min(r, lastRank)] };
};

/** Evenly spaced points along `span`, a point's own extent (`lead` before, `trail` after) kept on it,
 * at least `minStep` apart; `shift` moves the points off their slots' centres. */
const fittedSlots = (
  span: number,
  count: number,
  lead: number,
  trail: number,
  shift: number,
  minStep: number,
) => {
  const pitch = span / Math.max(1, count);
  const first = Math.max(pitch / 2 - shift, lead);
  const last = Math.min(span - pitch / 2 - shift, span - trail);
  const step = count > 1 ? Math.max(minStep, (last - first) / (count - 1)) : pitch;
  return { at: (slot: number) => first + step * slot, pitch: step };
};

/** A vertical tree's labels: each, centred under its node, takes the free room to its neighbours'
 * labels on its rank; one at a canvas edge shifts inward rather than lose what the edge would cut. */
const belowLabelBoxes = (
  nodes: readonly { id: string; x: number; y: number }[],
  natural: (node: any) => number,
  span: number,
): Map<string, LabelBox> => {
  const rows = new Map<number, { id: string; x: number; w: number }[]>();
  nodes.forEach((n) => {
    const row = rows.get(n.y) ?? [];
    row.push({ id: n.id, x: n.x, w: natural(n) });
    rows.set(n.y, row);
  });
  const boxes = new Map<string, LabelBox>();
  rows.forEach((row) => {
    row.sort((a, b) => a.x - b.x);
    const end = row.length - 1;
    // How far a label reaches toward each neighbour: half its width, plus what an edge pushes it over.
    const reach = row.map((n, i) => ({
      left: n.w / 2 + (i === end ? Math.max(0, n.w / 2 - (span - n.x)) : 0),
      right: n.w / 2 + (i === 0 ? Math.max(0, n.w / 2 - n.x) : 0),
    }));
    // Room on one side: an even share of the gap, or all of it the neighbour's reach leaves.
    const share = (gap: number, other: number) =>
      Math.max((gap - LABEL_COLUMN_GAP) / 2, gap - LABEL_COLUMN_GAP - other);
    row.forEach((n, i) => {
      const left = i > 0 ? share(n.x - row[i - 1].x, reach[i - 1].right) : n.x;
      const right = i < end ? share(row[i + 1].x - n.x, reach[i + 1].left) : span - n.x;
      const shifts = (i === 0 && left < right) || (i === end && right < left);
      const room = shifts ? left + right : 2 * Math.min(left, right);
      const width = Math.max(MIN_LABEL_WIDTH, Math.min(n.w, room));
      const centre = shifts
        ? Math.min(Math.max(n.x, n.x - left + width / 2), n.x + right - width / 2)
        : n.x;
      boxes.set(n.id, { width, offset: centre - n.x });
    });
  });
  return boxes;
};

/** A horizontal tree's labels: each runs right up to the nearest node its lines would cross, or to its `end`. */
const sideLabelBoxes = (
  nodes: readonly { id: string; x: number; y: number; symbolSize: number }[],
  lines: number,
  distance: number,
  end: (node: { y: number }) => number,
): Map<string, LabelBox> => {
  const rise = (n: { symbolSize: number }) => Math.max(n.symbolSize, lines) / 2;
  return new Map(
    nodes.map((n) => {
      const stop = Math.min(
        end(n),
        ...nodes
          .filter((o) => o.x > n.x && Math.abs(o.y - n.y) < rise(n) + rise(o))
          .map((o) => o.x - o.symbolSize / 2 - LABEL_COLUMN_GAP),
      );
      return [n.id, { width: Math.max(1, stop - n.x - n.symbolSize / 2 - distance), offset: 0 }];
    }),
  );
};

/** Sets each tree label's text: cut at its end, or, where end cuts on one rank read alike, at a point
 * that keeps the part setting it apart from those siblings. */
const cutTreeLabels = (nodes: any[], rankOf: (node: any) => number, fontSize: number) => {
  const cuts = nodes.map((n) => endEllipsis(n.name, n.label.width, fontSize));
  const alike = new Map<string, any[]>();
  nodes.forEach((n, i) => {
    n.labelText = cuts[i];
    if (cuts[i] === n.name) return;
    const key = `${rankOf(n)}|||${cuts[i]}`;
    const group = alike.get(key);
    if (group) group.push(n);
    else alike.set(key, [n]);
  });
  alike.forEach((group) => {
    if (group.length < 2) return;
    const taken = new Set<string>();
    group.forEach((n) => {
      const others: string[] = group.filter((o) => o.name !== n.name).map((o) => o.name);
      const shared = Math.max(0, ...others.map((o) => sharedHead(n.name, o)));
      const forms = cutForms(n.name, cutChars(n.label.width, fontSize), shared);
      // A form no sibling could also be cut to tells them apart; else any form no sibling shows.
      const text =
        forms.find((f) => !others.some((o) => readsAs(o, f))) ??
        forms.find((f) => !taken.has(f)) ??
        n.labelText;
      taken.add(text);
      n.labelText = text;
    });
  });
};

const cutChars = (width: number, fontSize: number) =>
  Math.floor(width / (fontSize * CUT_CHAR_WIDTH));

const endEllipsis = (name: string, width: number, fontSize: number): string =>
  name.length * fontSize * LABEL_CHAR_WIDTH <= width
    ? name
    : `${name.slice(0, Math.max(1, cutChars(width, fontSize) - 1))}…`;

/** A name cut to `fit` characters: its start and end kept at the balanced split, then a window from
 * inside it nearest the first `shared` characters' end, then the other splits. */
const cutForms = (name: string, fit: number, shared: number): string[] => {
  const keep = Math.max(2, fit - 1);
  const even = Math.floor(keep / 2);
  const split = (tail: number) => `${name.slice(0, keep - tail)}…${name.slice(name.length - tail)}`;
  const span = Math.max(1, fit - 2);
  const starts = Array.from({ length: Math.max(0, name.length - span - 1) }, (_, k) => k + 1);
  // One character before the first difference gives it context.
  const anchor = shared - 1;
  const windows = starts
    .sort((a, b) => Math.abs(a - anchor) - Math.abs(b - anchor) || a - b)
    .map((start) => `…${name.slice(start, start + span)}…`);
  const tails = Array.from({ length: keep - 1 }, (_, k) => k + 1).filter((tail) => tail !== even);
  return [...(even >= 1 ? [split(even)] : []), ...windows, ...tails.map(split)];
};

const sharedHead = (a: string, b: string): number => {
  let k = 0;
  while (k < a.length && a[k] === b[k]) k++;
  return k;
};

/** Whether `name` could be drawn as the cut `form`. */
const readsAs = (name: string, form: string): boolean => {
  const [head, middle, tail] = form.split("…");
  if (tail !== undefined) return name.slice(1, -1).includes(middle);
  return name.startsWith(head) && name.endsWith(middle) && name.length > form.length - 1;
};

// ECharts fits the nodes into 80% of the chart; a box on the layout's own extent draws it 1:1 where
// it was laid out, and keeps its aspect on resize. A flat extent widens to two units, as ECharts does.
const oneToOneBox = (nodes: any[], width: number, height: number) => {
  const placed = nodes.filter((n) => typeof n.x === "number" && typeof n.y === "number");
  if (!placed.length) return {};
  const extent = (axis: "x" | "y") => {
    const lo = Math.min(...placed.map((n) => n[axis]));
    const hi = Math.max(...placed.map((n) => n[axis]));
    return lo === hi ? [lo - 1, hi + 1] : [lo, hi];
  };
  const [left, right] = extent("x");
  const [top, bottom] = extent("y");
  const pct = (value: number, of: number) => `${(value / of) * 100}%`;
  return {
    left: pct(left, width),
    right: pct(width - right, width),
    top: pct(top, height),
    bottom: pct(height - bottom, height),
    preserveAspect: true,
  };
};

// Links between incidents ride beside the call edges as their own curves, cause to effect.
const incidentLinkOptions = (links: DrawnIncidentLink[], nodeIds: Set<string>) => {
  const color = cssToken("--color-incident-link", "#9333ea");
  return links
    .filter((l) => nodeIds.has(l.source) && nodeIds.has(l.target))
    .map((l) => {
      const likely = l.kind === "likely_cause";
      const lineStyle = {
        color,
        width: 2.5,
        type: likely ? "solid" : INCIDENT_RELATED_DASH,
        curveness: 0.35,
        opacity: 0.95,
        cap: STILL_EDGE_CAP,
      };
      return {
        source: l.source,
        target: l.target,
        value: 0,
        is_incident_link: true,
        tooltip: { show: false },
        symbol: likely ? ["none", "arrow"] : ["none", "none"],
        symbolSize: [0, 12],
        lineStyle,
        label: { show: false },
        emphasis: { focus: "none", lineStyle: { ...lineStyle, width: 3.5 } },
      };
    });
};

// Dark-mode red/orange/yellow come from tokens; the greens and light-mode values are the legacy palette with no exact token.
const nodeBorderColor = (health: ServiceHealthStatus, isDarkMode: boolean): string => {
  if (health === "critical")
    return isDarkMode ? cssToken("--color-error-500", "#ef4444") : "#f5222d";
  if (health === "warning")
    return isDarkMode ? cssToken("--color-orange-500", "#f97316") : "#fa8c16";
  if (health === "degraded")
    return isDarkMode ? cssToken("--color-amber-400", "#fbbf24") : "#faad14";
  return isDarkMode ? "#10b981" : "#52c41a";
};

// Resolves each health colour once per convert call; token reads force a style lookup.
const borderColorResolver = (isDarkMode: boolean) => {
  const memo = new Map<ServiceHealthStatus, string>();
  return (health: ServiceHealthStatus): string => {
    let color = memo.get(health);
    if (color === undefined) {
      color = nodeBorderColor(health, isDarkMode);
      memo.set(health, color);
    }
    return color;
  };
};

const formatNumber = (num: number) => {
  if (num >= 1000000) return (num / 1000000).toFixed(1) + "M";
  if (num >= 1000) return (num / 1000).toFixed(1) + "K";
  return num.toString();
};

const formatDate = (date: any) => {
  const year = String(date.getFullYear());
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  const seconds = String(date.getSeconds()).padStart(2, "0");

  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
};
