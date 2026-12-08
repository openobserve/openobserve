import {
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  type SimulationLinkDatum,
  type SimulationNodeDatum,
} from "d3-force";
import { toZonedTime } from "date-fns-tz";
import { resolveModelVendorLogo } from "./modelVendorLogo";
import { classifyEntity } from "./serviceClassification";
import { cssToken } from "@/utils/theme";
import {
  serviceHealthFromErrorRate,
  serviceNodeErrorRate,
  type ServiceHealthStatus,
} from "./serviceHealth";
import { gt } from "@/types/i18n";
import { escapeHtml } from "@/utils/html";
import { dataZoomBrushStyle } from "@/utils/chartTheme";
import { rasterIconUrl } from "./serviceIconRaster";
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

// Above this size hover scaling and neighbour dimming repaint the whole graph on every move,
// so a click highlights the neighbourhood instead.
export const SERVICE_GRAPH_HOVER_FOCUS_MAX_NODES = 100;

/** Lets a roam handler skip the label overlap pass that ECharts reruns on every graph zoom tick. */
export const createLabelOverlapGate = () => {
  let paused = false;
  return {
    pause: () => {
      paused = true;
    },
    resume: () => {
      paused = false;
    },
    layout: () => (paused ? {} : { hideOverlap: true }),
  };
};

export type LabelOverlapGate = ReturnType<typeof createLabelOverlapGate>;

// Dense rows need to spread faster than the symbols. At maximum zoom the rows
// are at least 32 pixels apart while symbols and text grow to twice their size.
const serviceGraphZoom = (
  pitch: number,
  defaultMax: number,
  crowdedBelow = 20,
  overlapGate?: LabelOverlapGate,
) => {
  const max = Math.max(defaultMax, Math.ceil(32 / pitch));
  const nodeScaleRatio = pitch < crowdedBelow ? 1 / (max - 1) : 1;
  return {
    nodeScaleRatio,
    // ECharts grows a node by (zoom - 1) * nodeScaleRatio + 1; icons are rasterized for the largest.
    maxNodeScale: (max - 1) * nodeScaleRatio + 1,
    ...(pitch < crowdedBelow
      ? { labelLayout: overlapGate ? overlapGate.layout : { hideOverlap: true } }
      : {}),
    scaleLimit: { min: 0.4, max },
  };
};

// Click focus above the hover limit: everything outside the selected node's neighbourhood fades.
export const FADED_NODE_OPACITY = 0.25;
export const FADED_EDGE_OPACITY = 0.1;

/**
 * Convert service graph data (nodes/edges) to ECharts tree format
 * @param graphData - Object containing nodes and edges arrays
 * @param layoutType - Layout orientation: 'horizontal' | 'vertical'
 * @param isDarkMode - Whether dark mode is active
 * @returns ECharts tree options
 */
export const convertServiceGraphToTree = (
  graphData: { nodes: any[]; edges: any[] },
  layoutType: string = "horizontal",
  isDarkMode: boolean = true,
  canvasHeight: number = 700,
  // Agent Graph page only: agents get the accent tint, a larger symbol and the halo ring.
  agentHighlight: boolean = false,
  selectedNodeId?: string,
  // Bitmap icons only for a chart that swaps them in through onIconsRasterized.
  rasterIcons: boolean = false,
) => {
  const nodesById = new Map(graphData.nodes.map((node) => [node.id, node]));
  const hoverFocus = graphData.nodes.length <= SERVICE_GRAPH_HOVER_FOCUS_MAX_NODES;

  // Build adjacency map for edges
  const edgesMap = new Map<string, any[]>();
  graphData.edges.forEach((edge: any) => {
    if (!edgesMap.has(edge.from)) {
      edgesMap.set(edge.from, []);
    }
    edgesMap.get(edge.from)!.push(edge);
  });

  // The synthetic entry edge (from null) is no parent; counting it would leave no roots
  // and build the tree in arbitrary order, mis-placing children.
  const nodesWithIncoming = new Set(
    graphData.edges.filter((e: any) => e.from != null).map((e: any) => e.to),
  );
  const rootNodes = graphData.nodes.filter((n: any) => !nodesWithIncoming.has(n.id));

  // The orthogonal layout squeezes every leaf row into the panel, so fonts and symbols shrink to
  // the row pitch; rows are counted on the same spanning forest that is rendered.
  const childrenById = new Map<string, any[]>();
  let leafRows = 0;
  const visit = (nodeId: string): boolean => {
    if (childrenById.has(nodeId) || !nodesById.has(nodeId)) return false;
    const children: any[] = [];
    childrenById.set(nodeId, children);
    for (const edge of edgesMap.get(nodeId) ?? []) {
      if (visit(edge.to)) children.push(edge);
    }
    if (!children.length) leafRows++;
    return true;
  };
  // Visit real roots first, then any disconnected cycles in input order.
  const roots = [...rootNodes, ...graphData.nodes].filter((node) => visit(node.id));
  // Usable vertical pixels: panel minus the top/bottom series insets (~4% each).
  const usableH = Math.max(120, canvasHeight * 0.92);
  // Pixels each leaf row gets after ECharts compresses the tree to fit the panel.
  const pitch = usableH / Math.max(1, leafRows);
  // A row's visual height is the LARGER of its node symbol and its TWO-LINE label
  // (a bold name line + a smaller "N req" line). Both must fit inside the pitch
  // (with a breathing gap) or rows collide. The two-line label is the real
  // driver here — budgeting only a single line lets the "req" line overlap the
  // next node, so size everything against the pitch as a whole.
  const ROW_GAP = 6; // min clear space between adjacent rows
  const avail = Math.max(10, pitch - ROW_GAP);
  // Two-line label total height ≈ nameFont*1.35 + reqFont*1.35, with req ≈ 0.83×
  // name. So total ≈ nameFont * 1.35 * 1.83 ≈ nameFont * 2.47. Invert to get the
  // name font that fits `avail`, capped at the comfortable 12px, floored at 7px.
  const labelFontSize = avail < 18 ? 12 : Math.max(7, Math.min(12, Math.floor(avail / 2.47)));
  const reqFontSize = Math.max(6, Math.round(labelFontSize * 0.83));
  const nameLineHeight = Math.round(labelFontSize * 1.35);
  const reqLineHeight = Math.round(reqFontSize * 1.35);
  // When even the shrunk two-line label can't fit the pitch (extreme density),
  // drop the secondary "N req" line and keep just the name — a single line still
  // fits, so the essential label stays readable instead of overlapping. The
  // dropped metric is still available on hover / in the side panel.
  const showReqLine = nameLineHeight + reqLineHeight <= avail;
  // Node symbol fits the pitch too (a 30px dot overlaps a 24px pitch regardless
  // of font). Comfortable 30px, shrunk toward 8px as rows tighten.
  const nodeSymbolSize = Math.max(8, Math.min(30, Math.round(avail)));
  // Tighten the label offset from the node as things shrink.
  const labelDistance = Math.max(3, Math.round(labelFontSize / 2));
  const { maxNodeScale, ...zoom } = serviceGraphZoom(pitch, 4);
  const nameRich = {
    fontSize: labelFontSize,
    fontWeight: "600",
    color: isDarkMode ? "#e4e7eb" : "#1f2937",
    lineHeight: nameLineHeight,
  };
  const requestsRich = {
    fontSize: reqFontSize,
    fontWeight: "normal",
    color: isDarkMode ? "#9ca3af" : "#6b7280",
    lineHeight: reqLineHeight,
  };

  const buildTree = (nodeId: string, incomingEdge: any = null): any => {
    const node = nodesById.get(nodeId);
    const outgoingEdges = edgesMap.get(nodeId) || [];
    const children = (childrenById.get(nodeId) ?? []).map((edge) => buildTree(edge.to, edge));

    // The node's own request count, as the graph view shows it; edge traffic stays on the edges.
    let totalRequests: number;

    if (typeof node.requests === "number") {
      totalRequests = node.requests;
    } else if (incomingEdge) {
      totalRequests = incomingEdge.total_requests ?? 0;
    } else {
      totalRequests = outgoingEdges.reduce(
        (sum: number, edge: any) => sum + (edge.total_requests ?? 0),
        0,
      );
    }

    // Node border: colored by this node's error rate relative to baseline
    const nodeErrorRate = serviceNodeErrorRate(node);
    const borderColor = nodeBorderColor(serviceHealthFromErrorRate(nodeErrorRate), isDarkMode);

    // Tree edges are always neutral gray — color belongs on node borders only
    const edgeColor = isDarkMode ? "#4a5568" : "#b0b7c3";

    // Passing the raw "agent" kind would draw the accent even where it is not wanted.
    const isAgentNode = node.service_type === "agent" && agentHighlight;
    const iconServiceType =
      node.service_type === "agent" && !agentHighlight ? null : node.service_type;

    // The padded agent viewBox shrinks its disc by 56/104; the factor restores it, then enlarges it 1.3x.
    const symbolSize = isAgentNode ? Math.round(nodeSymbolSize * 1.3 * (104 / 56)) : nodeSymbolSize;

    return {
      name: node.label || node.id,
      value: totalRequests,
      // The same circle + service-type icon as graph view; serviceGraphFocus draws it.
      nodeIcon: {
        name: node.id,
        borderColor,
        serviceType: iconServiceType,
        screenPx: symbolSize * maxNodeScale,
        raster: rasterIcons,
      },
      symbolSize,
      lineStyle: {
        color: edgeColor,
        width: 2,
      },
      itemStyle: {
        color: isDarkMode ? "#1a1f2e" : "#ffffff",
        borderColor: borderColor,
        borderWidth: 4,
      },
      emphasis: {
        scale: hoverFocus,
        label: {
          show: true,
          fontSize: 12,
          fontWeight: "bold",
        },
      },
      label: {
        show: true,
        position: layoutType === "vertical" ? "bottom" : "right",
        distance: labelDistance,
        formatter: (params: any) => {
          // Drop the "N req" line at extreme density (see showReqLine) so the
          // name line alone stays readable rather than the two lines colliding.
          // `{name|…}`/`{requests|…}` are ECharts rich-text tags, not i18n
          // placeholders, so they stay in code and only the label is translated.
          return showReqLine
            ? `{name|${params.name}}\n{requests|${gt("traces.graphTooltip.requestCount", {
                count: formatNumber(totalRequests),
              })}}`
            : `{name|${params.name}}`;
        },
        // Both lines auto-shrink with the row pitch so the two-line label
        // never overruns into the next node (see the sizing block above).
        rich: { name: nameRich, requests: requestsRich },
      },
      children: children.length > 0 ? children : undefined,
      // Carry identity so click handlers can detect collapsed boundary nodes
      // (name is the display label, not the id).
      id: node.id,
      is_group: node.is_group,
      service_type: node.service_type,
    };
  };

  const treeData = roots.map((node) => buildTree(node.id));

  // ECharts tree needs a single root - create virtual root if multiple trees
  const finalTreeData =
    treeData.length > 1
      ? [
          {
            name: "Services",
            isVirtualRoot: true,
            symbolSize: 1,
            itemStyle: { opacity: 0 },
            label: { show: false },
            // Edges to the invisible root are not real service calls.
            children: treeData.map((node) => ({
              ...node,
              lineStyle: { ...node.lineStyle, opacity: 0 },
            })),
          },
        ]
      : treeData;

  const options = {
    backgroundColor: "transparent", // Make chart background transparent to match graph view
    tooltip: {
      show: false, // Disabled — custom edge tooltips in ServiceGraph.vue handle this
    },
    series: [
      {
        type: "tree",
        data: finalTreeData,
        layout: "orthogonal",
        orient: layoutType === "vertical" ? "TB" : "LR",
        left: layoutType === "vertical" ? "2%" : "3%",
        right: layoutType === "vertical" ? "2%" : "20%",
        top: layoutType === "vertical" ? "8%" : "2%",
        bottom: layoutType === "vertical" ? "8%" : "2%",
        initialTreeDepth: -1,
        // Auto-shrunk to the fit-to-view compression so labels never overlap,
        // however many leaf rows there are (see the sizing block above).
        symbolSize: nodeSymbolSize,
        // Pan + wheel-zoom, but bounded: scaleLimit keeps the wheel from zooming
        // to extremes (the "erratic" feel), and wheel zoom centers on the cursor
        // so you can focus an area. The +/- buttons drive the same zoom.
        roam: true,
        ...zoom,
        // The selection ring and bold name are node states the graph draws, so ECharts selects nothing.
        selectedMode: false,
        label: {
          position: layoutType === "vertical" ? "bottom" : "right",
          distance: labelDistance,
          fontSize: labelFontSize,
          rotate: 0,
        },
        leaves: {
          label: {
            position: layoutType === "vertical" ? "bottom" : "right",
            distance: labelDistance,
            fontSize: labelFontSize,
            rotate: 0,
          },
        },
        emphasis: {
          focus: hoverFocus ? "relative" : "none",
        },
        blur: {
          itemStyle: { opacity: 0.15 },
          label: { opacity: 0.15 },
          lineStyle: { opacity: 0.08 },
        },
        expandAndCollapse: false,
        animationDuration: 550,
        animationDurationUpdate: 750,
      },
    ],
  };
  Object.assign(
    options.series[0],
    serviceGraphFocus(options.series[0], selectedNodeId, isDarkMode),
  );

  return { options, positions: null };
};

const computeLargeForceLayout = (
  nodes: { id: string }[],
  edges: { source: string; target: string }[],
) => {
  type Point = SimulationNodeDatum & { id: string };
  // D3 mutates coordinates and replaces link IDs with node references.
  const points: Point[] = nodes.map(({ id }) => ({ id }));
  const links = edges.map(({ source, target }) => ({ source, target }));
  const springs = forceLink<Point, SimulationLinkDatum<Point>>(links).id((node) => node.id);

  // Barnes–Hut repulsion avoids all-pairs work. Fixed ticks keep refreshes deterministic.
  const ticks = 36;
  forceSimulation(points)
    .stop()
    .alphaDecay(1 - Math.pow(0.001, 1 / ticks))
    .force("links", springs)
    .force("charge", forceManyBody())
    .force("collision", forceCollide(10).iterations(3))
    .tick(ticks);
  return new Map(points.map((point) => [point.id, point]));
};

/**
 * Fruchterman-Reingold force-directed layout.
 *
 * Produces the organic, well-spread graph layout used by service-graph views.
 * No external dependencies — runs as a pure-JS physics simulation.
 *
 * Algorithm:
 *  1. Initialise nodes in a circle (avoids singularities).
 *  2. Iterate: repel all node pairs, attract connected pairs.
 *  3. Clamp each step by a temperature that cools each iteration.
 *  4. Normalise final bounding box → canvas with padding.
 */
const computeForceLayout = (
  nodes: any[],
  edges: any[],
  width: number,
  height: number,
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

  // ── 1. Initialise on a circle to avoid singularities ─────────────────────
  const pos = new Map<string, { x: number; y: number }>();
  nodes.forEach((node, i) => {
    const angle = (2 * Math.PI * i) / n;
    const r = Math.min(W, H) * 0.32;
    pos.set(node.id, {
      x: W / 2 + r * Math.cos(angle),
      y: H / 2 + r * Math.sin(angle),
    });
  });

  // Deduplicate edges (undirected for layout purposes). Only keep edges whose
  // BOTH endpoints have a position — a dangling endpoint (e.g. an edge left
  // pointing at a node removed by collapse/filtering) would otherwise crash the
  // force loops below at `pos.get(endpoint).x`. Filtering here fixes it once for
  // every loop (repulsion, edge-repulsion, attraction).
  const seen = new Set<string>();
  const layoutEdges: { u: string; v: string }[] = [];
  edges.forEach((e: any) => {
    if (!pos.has(e.from) || !pos.has(e.to)) return;
    const key = [e.from, e.to].sort().join("→");
    if (!seen.has(key)) {
      seen.add(key);
      layoutEdges.push({ u: e.from, v: e.to });
    }
  });

  const ids = nodes.map((nd: any) => nd.id);

  // ── 2. Simulation ─────────────────────────────────────────────────────────
  const ITERATIONS = 350;
  let temp = Math.min(W, H) * 0.3; // initial max displacement
  const cooling = temp / (ITERATIONS + 1);

  for (let iter = 0; iter < ITERATIONS; iter++) {
    const disp = new Map<string, { x: number; y: number }>();
    ids.forEach((id: string) => disp.set(id, { x: 0, y: 0 }));

    // Repulsive forces — O(n²), fast enough for typical service graphs (<200 nodes)
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const u = ids[i],
          v = ids[j];
        const pu = pos.get(u)!,
          pv = pos.get(v)!;
        const dx = pu.x - pv.x;
        const dy = pu.y - pv.y;
        const dist = Math.sqrt(dx * dx + dy * dy) || 0.01;
        const fr = (k * k) / dist;
        const nx = (dx / dist) * fr;
        const ny = (dy / dist) * fr;
        const du = disp.get(u)!;
        du.x += nx;
        du.y += ny;
        const dv = disp.get(v)!;
        dv.x -= nx;
        dv.y -= ny;
      }
    }

    // Node-on-edge repulsion: push nodes away from edges they are not endpoints of
    const edgeRepelDist = k * 1.2; // min clearance between a node and a passing edge
    ids.forEach((id: string) => {
      const p = pos.get(id)!;
      layoutEdges.forEach(({ u, v }) => {
        if (id === u || id === v) return;
        const pu = pos.get(u)!,
          pv = pos.get(v)!;
        const ex = pv.x - pu.x,
          ey = pv.y - pu.y;
        const len2 = ex * ex + ey * ey;
        if (len2 < 1) return;
        const t = Math.max(0, Math.min(1, ((p.x - pu.x) * ex + (p.y - pu.y) * ey) / len2));
        const cx = pu.x + t * ex,
          cy = pu.y + t * ey;
        const dx = p.x - cx,
          dy = p.y - cy;
        const dist = Math.sqrt(dx * dx + dy * dy) || 0.01;
        if (dist < edgeRepelDist) {
          const force = ((edgeRepelDist - dist) / dist) * k * 0.8;
          const d = disp.get(id)!;
          d.x += (dx / dist) * force;
          d.y += (dy / dist) * force;
        }
      });
    });

    // Attractive forces — along edges only
    layoutEdges.forEach(({ u, v }) => {
      if (!pos.has(u) || !pos.has(v)) return;
      const pu = pos.get(u)!,
        pv = pos.get(v)!;
      const dx = pu.x - pv.x;
      const dy = pu.y - pv.y;
      const dist = Math.sqrt(dx * dx + dy * dy) || 0.01;
      const fa = (dist * dist) / k;
      const nx = (dx / dist) * fa;
      const ny = (dy / dist) * fa;
      const du = disp.get(u)!;
      du.x -= nx;
      du.y -= ny;
      const dv = disp.get(v)!;
      dv.x += nx;
      dv.y += ny;
    });

    // Apply displacements clamped by temperature, keep within working area
    ids.forEach((id: string) => {
      const p = pos.get(id)!;
      const d = disp.get(id)!;
      const dlen = Math.sqrt(d.x * d.x + d.y * d.y) || 0.01;
      const scale = Math.min(dlen, temp) / dlen;
      p.x = Math.max(0, Math.min(W, p.x + d.x * scale));
      p.y = Math.max(0, Math.min(H, p.y + d.y * scale));
    });

    temp = Math.max(0, temp - cooling);
  }

  // ── 3. Normalise bounding box → full canvas with padding ─────────────────
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity;
  pos.forEach((p) => {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  });
  const rangeX = maxX - minX || 1;
  const rangeY = maxY - minY || 1;

  // Scale uniformly so the layout fills without distortion, then centre
  const scale = Math.min(W / rangeX, H / rangeY);
  const offsetX = PAD_LEFT + (W - rangeX * scale) / 2;
  const offsetY = PAD_TOP + (H - rangeY * scale) / 2;

  const result = new Map<string, { x: number; y: number }>();
  pos.forEach((p, id) => {
    result.set(id, {
      x: offsetX + (p.x - minX) * scale,
      y: offsetY + (p.y - minY) * scale,
    });
  });
  return result;
};

// ── Service-type icon helper ──────────────────────────────────────────────────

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
  database:
    `<ellipse cx="12" cy="5" rx="9" ry="3"/>` +
    `<path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/>` +
    `<path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/>`,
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

// Server SVG — used as fallback when no rule matches
const SERVER_ICON_SVG =
  `<rect x="2" y="2" width="20" height="8" rx="2" ry="2"/>` +
  `<rect x="2" y="14" width="20" height="8" rx="2" ry="2"/>` +
  `<line x1="6" y1="6" x2="6.01" y2="6"/>` +
  `<line x1="6" y1="18" x2="6.01" y2="18"/>`;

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
  selected = false,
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
  const AGENT_ACCENT = !isAgent
    ? ""
    : isDark
      ? cssToken("--color-indigo-300", "#a5b4fc")
      : cssToken("--color-indigo-500", "#6366f1");
  const iconColor = isAgent ? AGENT_ACCENT : isDark ? "#e4e7eb" : "#374151";
  const bgColor = isAgent
    ? isDark
      ? cssToken("--color-indigo-900", "#312e81") // dark indigo disc wash
      : cssToken("--color-indigo-50", "#eef2ff") // light indigo wash
    : isDark
      ? "#1a1f2e"
      : "#ffffff";

  // Normalize: lowercase and collapse hyphens/underscores to spaces so
  // "load-generator" and "load_generator" both match /load/ or /generator/.
  const n = (name || "").toLowerCase().replace(/[-_]/g, " ");

  // Authoritative kind (from backend service_type) wins; else fall back to
  // name-regex matching.
  const authoritative = iconSvgForType(serviceType);
  const matched = SERVICE_ICON_RULES.find(({ regex }) => regex.test(n));
  const icon = authoritative ?? (matched ? matched.svg : SERVER_ICON_SVG);

  // Agents use a padded 104-wide viewBox so their halo ring fits around the r=24 disc;
  // the call sites scale agent symbols by 104/56 so the disc matches its neighbours.
  const cx = isAgent ? 52 : 28;
  const cy = isAgent ? 52 : 28;
  const viewBox = isAgent ? "0 0 104 104" : "0 0 56 56";
  const iconTx = isAgent ? 40 : 16; // icon 24×24 top-left so it centres on disc

  // A static halo: canvas draws symbols as still images, so an animated one would freeze.
  const halo = isAgent
    ? `<circle cx="${cx}" cy="${cy}" r="35" fill="none" stroke="${AGENT_ACCENT}" stroke-width="2" opacity="0.4"/>`
    : "";

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}">` +
    halo +
    `<circle cx="${cx}" cy="${cy}" r="24" fill="${bgColor}" stroke="${borderColor}" stroke-width="4"${dashedRing ? ' stroke-dasharray="6 4" pathLength="150"' : ""}/>` +
    selectionRing(cx, cy, selected) +
    `<g transform="translate(${iconTx},${iconTx})" fill="none" stroke="${iconColor}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">` +
    icon +
    `</g></svg>`;

  return `data:image/svg+xml;base64,${btoa(encodeURIComponent(svg).replace(/%([0-9A-F]{2})/g, (_, p1) => String.fromCharCode(parseInt(p1, 16))))}`;
}

/**
 * Compose a vendor brand logo into the SAME 56×56 circle+border frame the chip
 * icons use, so a model node with a logo is visually identical in size to every
 * other node. Without the frame the raw logo fills the whole ECharts symbol box
 * (~2.3× the glyph area) and drops the border — making e.g. the Anthropic mark
 * look oversized next to its neighbours. The logo is embedded via <image> in the
 * same 24×24 inset region as the icons, preserveAspectRatio-contained.
 */
function getModelLogoDataUrl(logoUrl: string, borderColor: string, selected: boolean): string {
  // Brand marks are drawn on a WHITE inner disc regardless of theme: vendor
  // logos are authored for a light ground (many are a dark/mono mark on
  // transparent), so on a dark node background they'd vanish. The white disc
  // guarantees contrast for every vendor, light or dark theme.
  // The logo fills a 34×34 region centered in the 56 box (was 20×20 — too
  // small next to the stroked chip icons), clipped to the disc so square PNGs
  // don't spill past the circle.
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 56 56">` +
    `<defs><clipPath id="c"><circle cx="28" cy="28" r="22"/></clipPath></defs>` +
    `<circle cx="28" cy="28" r="24" fill="#ffffff" stroke="${borderColor}" stroke-width="4"/>` +
    selectionRing(28, 28, selected) +
    `<image href="${logoUrl}" x="11" y="11" width="34" height="34" ` +
    `preserveAspectRatio="xMidYMid meet" clip-path="url(#c)"/>` +
    `</svg>`;
  return `data:image/svg+xml;base64,${btoa(encodeURIComponent(svg).replace(/%([0-9A-F]{2})/g, (_, p1) => String.fromCharCode(parseInt(p1, 16))))}`;
}

function getServiceIconSvg(
  name: string,
  isDark: boolean,
  borderColor: string,
  serviceType?: string | null,
  selected = false,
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
      return getModelLogoDataUrl(vendorLogo, borderColor, selected);
    }
  }
  const t = serviceType ?? "";
  // Graph nodes carry no real-service flag: an empty type or "service" (a collapsed service group) is instrumented.
  const kind = classifyEntity(t === "" || t === "service", t);
  const isInferredDependency = ["datastore", "queue", "external", "rpc"].includes(kind);
  return getServiceIconDataUrl(
    name,
    isDark,
    borderColor,
    serviceType,
    isInferredDependency,
    selected,
  );
}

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

export const MAX_NETWORK_NODE_SYMBOL_SIZE = 110;

/** What a service graph node's icon is drawn from; `screenPx` is its size at maximum zoom. */
export interface ServiceGraphNodeIcon {
  name: string;
  borderColor: string;
  serviceType: string | null | undefined;
  screenPx: number;
  raster?: boolean;
}

/** The focus a selection draws: the selected node, its neighbours, and whether the rest fades. */
export interface ServiceGraphFocusIds {
  selected: string | undefined;
  neighbourhood: ReadonlySet<string>;
  fades: boolean;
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
  // Agent accent treatment (tint/size/halo) — Agent Graph page only. See
  // convertServiceGraphToTree for the rationale.
  agentHighlight: boolean = false,
  // Bitmap icons only for a chart that swaps them in through onIconsRasterized.
  rasterIcons: boolean = false,
) => {
  // Graph view supports 'force' (organic) and 'layered' (directed left→right,
  // dependencies pinned as terminal leaves). Tree layouts ('horizontal',
  // 'vertical') use convertServiceGraphToTree instead.
  const normalizedLayoutType = layoutType === "layered" ? "layered" : "force";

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
  let maxRank = 0;
  if (normalizedLayoutType === "layered") {
    const preds = new Map<string, string[]>();
    validNodes.forEach((n: any) => preds.set(n.id, []));
    graphData.edges.forEach((e: any) => {
      // Skip the entry edge (from == null): it is not a real predecessor, and
      // counting it would push the true root (the app) to rank 1+, cascading a
      // wrong depth onto the whole chain.
      if (e.from != null && preds.has(e.to)) preds.get(e.to)!.push(e.from);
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
    validNodes.forEach((n: any) => visit(n.id, new Set()));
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
      if (e.from != null) hasOutgoing.add(e.from);
    });
    maxRank = Math.max(0, ...rank.values());
    validNodes.forEach((n: any) => {
      if (n.service_type && !hasOutgoing.has(n.id)) {
        rank.set(n.id, maxRank); // terminal (leaf) inferred dependency
      }
    });
  }

  // Vertical slot per node within its rank column, so same-rank nodes don't
  // stack. rankMembers[rank] = ordered node ids; ySlot maps id → index.
  const ySlot = new Map<string, number>();
  const rankSize = new Map<number, number>();
  if (normalizedLayoutType === "layered") {
    const counter = new Map<number, number>();
    validNodes.forEach((n: any) => {
      const r = rank.get(n.id) ?? 0;
      rankSize.set(r, (rankSize.get(r) ?? 0) + 1);
    });
    validNodes.forEach((n: any) => {
      const r = rank.get(n.id) ?? 0;
      const idx = counter.get(r) ?? 0;
      ySlot.set(n.id, idx);
      counter.set(r, idx + 1);
    });
  }

  // ECharts fits the outermost rows into 80% of the canvas in graph mode.
  const rankPitch = (count: number) =>
    count > 1 ? Math.max(1, canvasHeight * 0.8) / (count - 1) : Infinity;
  const denseForce = normalizedLayoutType === "force" && validNodes.length > 12;
  // The circular force layout needs space on both sides of each node for neighbouring labels.
  const tightestPitch = denseForce
    ? Math.max(1, Math.min(canvasWidth, canvasHeight) * 0.8) / (3 * Math.sqrt(validNodes.length))
    : rankPitch(Math.max(0, ...rankSize.values()));

  const nodes = validNodes.map((node: any) => {
    const metrics = nodeMetrics.get(node.id) || {
      requests: 0,
      errors: 0,
      connections: 0,
    };
    const errorRate = serviceNodeErrorRate(node);

    const borderColor = nodeBorderColor(serviceHealthFromErrorRate(errorRate), isDarkMode);

    // Node size: scales with request volume (70–110 px range)
    const baseSymbolSize = Math.max(
      70,
      Math.min(MAX_NETWORK_NODE_SYMBOL_SIZE, Math.log10(metrics.requests + 1) * 28),
    );
    // Passing the raw "agent" kind would draw the accent even where it is not wanted.
    const isAgentNode = node.service_type === "agent" && agentHighlight;
    const iconServiceType =
      node.service_type === "agent" && !agentHighlight ? null : node.service_type;

    // The padded agent viewBox shrinks its disc by 56/104; the factor restores it, then enlarges it 1.3x.
    const symbolSize = isAgentNode ? Math.round(baseSymbolSize * 1.3 * (104 / 56)) : baseSymbolSize;

    // Use cached position if available
    const cachedPos = cachedPositions?.get(node.id);
    const nodeData: any = {
      id: node.id,
      name: node.label || node.id,
      // Carry group identity so the click handler can detect collapsed nodes.
      is_group: node.is_group,
      service_type: node.service_type,
      value: metrics.requests,
      errors: metrics.errors,
      error_rate: errorRate,
      // Circle with health-coloured border + service-type icon; serviceGraphFocus draws it.
      nodeIcon: {
        name: node.id,
        borderColor,
        serviceType: iconServiceType,
        screenPx: 0,
        raster: rasterIcons,
      },
      symbolSize,
      // Edges hide the series tooltip, so each node turns its own back on.
      tooltip: {
        show: true,
        formatter: `
          <strong>${escapeHtml(node.label || node.id)}</strong><br/>
          ${gt("traces.graphTooltip.requests", { value: formatNumber(metrics.requests) })}<br/>
          ${gt("traces.graphTooltip.errors", { value: formatNumber(metrics.errors) })}<br/>
          ${gt("traces.graphTooltip.errorRate", { value: errorRate.toFixed(2) })}
        `,
      },
    };

    // If we have cached positions, use them and set fixed: true
    if (cachedPos) {
      nodeData.x = cachedPos.x;
      nodeData.y = cachedPos.y;
      nodeData.fixed = true;
    } else if (normalizedLayoutType === "layered") {
      // Layered: x from rank column (left→right); dependencies pinned right.
      // y spreads same-rank nodes evenly down the column.
      const r = rank.get(node.id) ?? 0;
      const colGap = canvasWidth / (Math.max(1, maxRank) + 1);
      nodeData.x = colGap * (r + 0.5);
      const count = rankSize.get(r) ?? 1;
      const rowGap = canvasHeight / (count + 1);
      nodeData.y = rowGap * ((ySlot.get(node.id) ?? 0) + 1);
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

  // Detect bidirectional edges and assign curvature direction
  // For bidirectional edges, one edge curves left, the other curves right
  const edgeCurvature = new Map<string, number>();
  const processedPairs = new Set<string>();

  edgeMap.forEach((edge, key) => {
    const reverseKey = `${edge.to}|||${edge.from}`;
    const pairKey = [edge.from, edge.to].sort().join("|||");

    if (edgeMap.has(reverseKey) && !processedPairs.has(pairKey)) {
      // This is a bidirectional edge
      processedPairs.add(pairKey);

      // Assign curvature to both directions
      // Positive curvature for one direction, negative for the other
      edgeCurvature.set(key, 0.2);
      edgeCurvature.set(reverseKey, -0.2);
    } else if (!edgeCurvature.has(key)) {
      // Not bidirectional, no curvature needed
      edgeCurvature.set(key, 0);
    }
  });

  const edgeColor = isDarkMode ? "#4a5568" : "#b0b7c3";
  const hoverFocus = validNodes.length <= SERVICE_GRAPH_HOVER_FOCUS_MAX_NODES;

  // Shared edge styling lives on the series; an edge carries only what differs from it.
  const edges = Array.from(edgeMap.entries()).map(([edgeKey, edge]: [string, any]) => {
    const curveness = edgeCurvature.get(edgeKey) || 0;
    return {
      source: edge.from,
      target: edge.to,
      value: edge.total_requests || 0,
      ...(curveness ? { lineStyle: { curveness } } : {}),
    };
  });

  // Determine if we should use force layout or fixed positions
  const hasPositions = cachedPositions && cachedPositions.size > 0;

  // Compute hierarchical layout when no cached positions exist.
  // Columns = call depth from root services; rows = nodes within each column.
  // Positions are mapped directly to canvas pixels so nodes fill the full space.
  if (normalizedLayoutType === "force" && !hasPositions) {
    const positions = denseForce
      ? computeLargeForceLayout(nodes, edges)
      : computeForceLayout(nodes, graphData.edges, canvasWidth, canvasHeight);
    nodes.forEach((node: any) => {
      const pos = positions.get(node.id);
      if (pos) {
        node.x = pos.x;
        node.y = pos.y;
        node.fixed = true;
      }
    });
  }

  // A single scale keeps request volumes comparable across sparse and crowded ranks.
  const largestSymbol = Math.max(1, ...nodes.map((node) => node.symbolSize));
  const symbolScale = Math.min(1, Math.max(10, tightestPitch - 5) / largestSymbol);

  // Set per-node label position based on x/y to avoid canvas edge clipping.
  // Must include all styling props since per-node label does not fully inherit series-level label.
  const bottomThreshold = canvasHeight * 0.7;
  const rightThreshold = canvasWidth * 0.72;
  const baseLabelStyle = {
    show: true,
    distance: 8,
    fontSize: 12,
    fontWeight: 500,
    color: isDarkMode ? "#e4e7eb" : "#374151",
    textBorderColor: isDarkMode ? "rgba(0,0,0,0.85)" : "rgba(255,255,255,0.95)",
    textBorderWidth: 3,
  };
  nodes.forEach((node: any) => {
    const x = node.x ?? 0;
    const y = node.y ?? 0;
    let position: string;
    node.symbolSize *= symbolScale;
    const pitch = denseForce ? tightestPitch : rankPitch(rankSize.get(rank.get(node.id) ?? 0) ?? 0);
    if (pitch < node.symbolSize + 30) {
      position = "right";
    } else if (y >= bottomThreshold) {
      // Bottom nodes: right side has leftover canvas space; bottom-right corner → right avoids bottom clip
      position = "bottom";
    } else if (x >= rightThreshold) {
      // Right-edge nodes: label goes below the node so it doesn't extend past the canvas right edge
      position = "bottom";
    } else {
      position = "right";
    }
    node.label = { ...baseLabelStyle, position };
  });

  // Use "none" layout when we have fixed positions (D3-force computed or cached)
  const layoutMode = "none";
  const labelOverlap = createLabelOverlapGate();
  const { maxNodeScale, ...zoom } = denseForce
    ? // Local gaps in force clusters can be much smaller than the average pitch.
      serviceGraphZoom(
        tightestPitch,
        Math.max(5, Math.ceil(72 / tightestPitch)),
        largestSymbol,
        labelOverlap,
      )
    : serviceGraphZoom(tightestPitch, 3, undefined, labelOverlap);
  for (const node of nodes) node.nodeIcon.screenPx = node.symbolSize * maxNodeScale;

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
        data: nodes,
        links: edges,
        // Pan + bounded wheel-zoom (scaleLimit below tames the extremes).
        roam: true,
        ...zoom,
        draggable: false,
        // ECharts' single selection moves to a clicked edge; the graph draws the node selection itself.
        selectedMode: false,
        animationDurationUpdate: 200,
        animationEasingUpdate: "cubicOut",
        tooltip: { show: false },
        label: {
          show: true,
          formatter: (params: any) => params.data.name,
        },
        // Opacity 1 lets adjacency focus dim image symbols.
        itemStyle: { opacity: 1 },
        emphasis: {
          focus: hoverFocus ? "adjacency" : "none",
          scale: hoverFocus,
          label: {
            show: true,
            fontSize: 13,
            fontWeight: "bold",
          },
          lineStyle: {
            type: "solid",
            width: 4,
            opacity: 1,
            color: edgeColor,
          },
        },
        lineStyle: {
          width: 4,
          color: edgeColor,
          type: "solid",
          opacity: 0.6,
        },
        edgeSymbol: ["none", "arrow"],
        edgeSymbolSize: [0, 10],
      },
    ],
  };
  Object.assign(
    options.series[0],
    serviceGraphFocus(options.series[0], selectedNodeId, isDarkMode),
  );

  return { options, labelOverlap: "labelLayout" in zoom ? labelOverlap : undefined };
};

// Series data drawing `selectedId` as selected; above the hover limit the rest of the graph fades.
// `series` is a converter's own series, whose nodes carry `nodeIcon`.
export const serviceGraphFocus = (
  series: { type: string; data: any[]; links?: any[] },
  selectedId: string | undefined,
  isDarkMode: boolean,
): { data: any[]; links?: any[] } => {
  const focus = serviceGraphFocusIds(series, selectedId);
  return series.type === "tree"
    ? { data: treeFocus(series.data, focus, isDarkMode) }
    : graphFocus(series.data, series.links ?? [], focus, isDarkMode);
};

/** Focus of `selectedId` in a converter's series; a node that is not drawn focuses nothing. */
export const serviceGraphFocusIds = (
  series: { type: string; data: any[]; links?: any[] },
  selectedId: string | undefined,
): ServiceGraphFocusIds => {
  const neighbourhood =
    selectedId === undefined
      ? null
      : series.type === "tree"
        ? treeNeighbourhood(series.data, null, selectedId)
        : series.data.some((node) => node.id === selectedId)
          ? graphNeighbourhood(selectedId, series.links ?? [])
          : null;
  if (!neighbourhood) return { selected: undefined, neighbourhood: new Set(), fades: false };
  const count = series.type === "tree" ? countTreeNodes(series.data) : series.data.length;
  return {
    selected: selectedId,
    neighbourhood,
    fades: count > SERVICE_GRAPH_HOVER_FOCUS_MAX_NODES,
  };
};

/** The image a node draws, with the selection ring when selected. */
export const serviceGraphNodeImage = (
  icon: ServiceGraphNodeIcon,
  isDarkMode: boolean,
  selected: boolean,
): string => {
  const svg = getServiceIconSvg(
    icon.name,
    isDarkMode,
    icon.borderColor,
    icon.serviceType,
    selected,
  );
  return icon.raster ? rasterIconUrl(svg, icon.screenPx) : svg;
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

// Image symbols ignore itemStyle borders, so a selected node carries its ring in the symbol.
const selectionRing = (cx: number, cy: number, selected: boolean) =>
  selected
    ? `<circle cx="${cx}" cy="${cy}" r="26.75" fill="none" stroke="${cssToken("--color-blue-500", "#3b82f6")}" stroke-width="2.5"/>`
    : "";

const nodeSymbol = (icon: ServiceGraphNodeIcon, isDarkMode: boolean, selected: boolean) =>
  `image://${serviceGraphNodeImage(icon, isDarkMode, selected)}`;

const graphFocus = (nodes: any[], links: any[], focus: ServiceGraphFocusIds, isDark: boolean) => {
  const { selected, neighbourhood, fades } = focus;
  const faded = (id: string) => fades && !neighbourhood.has(id);
  const data = nodes.map((node) => ({
    ...node,
    symbol: nodeSymbol(node.nodeIcon, isDark, node.id === selected),
    ...(node.id === selected ? { label: boldNameLabel(node.label) } : {}),
    ...(faded(node.id)
      ? {
          itemStyle: { opacity: FADED_NODE_OPACITY },
          label: { ...node.label, opacity: FADED_NODE_OPACITY },
        }
      : {}),
  }));
  // Below the hover limit links never fade, and resending them would undo the hover dashes.
  if (nodes.length <= SERVICE_GRAPH_HOVER_FOCUS_MAX_NODES) return { data };
  return {
    data,
    links: links.map((link) =>
      fades && link.source !== selected && link.target !== selected
        ? { ...link, lineStyle: { ...link.lineStyle, opacity: FADED_EDGE_OPACITY } }
        : link,
    ),
  };
};

// ECharts selects nothing in these series, so the selected name is bolded in its own label.
const boldNameLabel = (label: any) =>
  label?.rich?.name
    ? { ...label, rich: { ...label.rich, name: { ...label.rich.name, fontWeight: "bold" } } }
    : { ...label, fontWeight: "bold" };

const graphNeighbourhood = (selectedId: string, links: any[]) => {
  const ids = new Set([selectedId]);
  for (const link of links) {
    if (link.source === selectedId) ids.add(link.target);
    if (link.target === selectedId) ids.add(link.source);
  }
  return ids;
};

// Tree focus is the selected node, its parent and its children in the rendered spanning tree.
const treeFocus = (roots: any[], focus: ServiceGraphFocusIds, isDark: boolean): any[] => {
  const { selected, neighbourhood, fades } = focus;
  const decorate = (node: any, parent: any): any => {
    const children = node.children?.map((child: any) => decorate(child, node));
    if (node.isVirtualRoot) return { ...node, children };
    const faded = fades && !neighbourhood.has(node.id);
    // Edges from the invisible root stay hidden.
    const edgeFaded =
      fades && parent && !parent.isVirtualRoot && (faded || !neighbourhood.has(parent.id));
    return {
      ...node,
      symbol: nodeSymbol(node.nodeIcon, isDark, node.id === selected),
      ...(node.id === selected ? { label: boldNameLabel(node.label) } : {}),
      ...(faded
        ? {
            itemStyle: { ...node.itemStyle, opacity: FADED_NODE_OPACITY },
            label: { ...node.label, opacity: FADED_NODE_OPACITY },
          }
        : {}),
      ...(edgeFaded ? { lineStyle: { ...node.lineStyle, opacity: FADED_EDGE_OPACITY } } : {}),
      children,
    };
  };
  return roots.map((root) => decorate(root, null));
};

const treeNeighbourhood = (
  nodes: any[],
  parent: any,
  selectedId: string | undefined,
): Set<string> | null => {
  for (const node of nodes) {
    if (node.id === selectedId && !node.isVirtualRoot) {
      const ids = new Set<string>([
        node.id,
        ...(node.children ?? []).map((child: any) => child.id),
      ]);
      if (parent && !parent.isVirtualRoot) ids.add(parent.id);
      return ids;
    }
    const found = treeNeighbourhood(node.children ?? [], node, selectedId);
    if (found) return found;
  }
  return null;
};

const countTreeNodes = (nodes: any[]): number =>
  nodes.reduce(
    (sum, node) => sum + (node.isVirtualRoot ? 0 : 1) + countTreeNodes(node.children ?? []),
    0,
  );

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
