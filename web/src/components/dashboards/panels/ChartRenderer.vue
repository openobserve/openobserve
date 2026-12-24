<!-- Copyright 2026 OpenObserve Inc.

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
-->

<template>
  <!-- eslint-disable-next-line vuejs-accessibility/mouse-events-have-key-events, vuejs-accessibility/no-static-element-interactions -- hover crosshair and right-click shortcut; a dashboard panel's own menu offers the Data view and Create alert from the keyboard -->
  <div
    data-test="chart-renderer"
    ref="chartRef"
    :id="chartId"
    :role="label ? 'img' : undefined"
    :aria-label="label || undefined"
    class="chart-container h-full w-full"
    :class="{ 'chart-canvas-pixelated': fractionalPixelRatio }"
    @mouseover="
      () => {
        // if hoveredSeriesState is not null then set panelId
        if (hoveredSeriesState) hoveredSeriesState.panelId = data?.extras?.panelId;
      }
    "
    @mouseleave="onChartMouseLeave"
    @contextmenu="handleNativeContextMenu"
  ></div>
</template>

<script lang="ts">
// Find the index of the nearest value in a sorted array
// used in timeseries hovering across all charts to find nearest dataindex
function findNearestIndex(sortedArray: any, target: any) {
  let left = 0;
  let right = sortedArray.length - 1;
  let nearestIndex = -1;

  while (left <= right) {
    const mid = Math.floor((left + right) / 2);

    if (sortedArray[mid][0] === target) {
      return mid; // Found the target at index mid
    }

    if (
      nearestIndex === -1 ||
      Math.abs(sortedArray[mid][0] - target) < Math.abs(sortedArray[nearestIndex][0] - target)
    ) {
      nearestIndex = mid; // Update nearestIndex if current element is closer to the target
    }

    if (sortedArray[mid][0] < target) {
      left = mid + 1; // Target is in the right half
    } else {
      right = mid - 1; // Target is in the left half
    }
  }

  return nearestIndex; // Return the index of the nearest value
}

import { throttle } from "lodash-es";
import {
  defineComponent,
  ref,
  useId,
  onMounted,
  watch,
  onUnmounted,
  nextTick,
  onActivated,
  onDeactivated,
  inject,
  toRaw,
  type PropType,
} from "vue";
import type { I18nText } from "@/types/i18n";
import { useStore } from "vuex";
import useBreakpoint from "@/composables/useBreakpoint";
import { useTheme } from "@/composables/useTheme";
import { currentDevicePixelRatio, useChartPixelRatio } from "@/composables/useDevicePixelRatio";
import { chartColor } from "@/utils/chartTheme";
import * as echarts from "echarts/core";
import type { ECElementEvent } from "echarts";
import {
  BarChart,
  LineChart,
  CustomChart,
  GaugeChart,
  PieChart,
  ScatterChart,
  HeatmapChart,
  SankeyChart,
  TreeChart,
  GraphChart,
  PictorialBarChart,
  TreemapChart,
  SunburstChart,
  FunnelChart,
  BoxplotChart,
} from "echarts/charts";
import {
  TitleComponent,
  TooltipComponent,
  GridComponent,
  ToolboxComponent,
  DatasetComponent,
  LegendComponent,
  PolarComponent,
  VisualMapComponent,
  DataZoomComponent,
  MarkLineComponent,
  MarkAreaComponent,
  GraphicComponent,
  AriaComponent,
} from "echarts/components";
import { LabelLayout, UniversalTransition } from "echarts/features";
import { CanvasRenderer, SVGRenderer } from "echarts/renderers";
import { withChartFont } from "@/utils/fonts";
import { withoutEntrance } from "@/utils/dashboard/chartMotion";
import {
  heatmapHoverTime,
  heatmapSyncPointer,
  heatmapZoomRange,
} from "@/utils/dashboard/heatmapTimeAxis";
import {
  STATE_TIMELINE_ROW_ZOOM_IDS,
  readRowWindow,
  rowWindowFromEvent,
  withRowWindow,
  type RowWindow,
} from "@/utils/dashboard/convertStateTimelineData";
import type { MovedNodes } from "@/utils/dashboard/convertNodeGraphData";
import {
  indexesNearX,
  isLineStrokeEvent,
  lineSeriesAtPoint,
  lineStrokeEventsPatch,
  nearestIndexByX,
  withLineStrokeEvents,
  type LineStrokeEvent,
  type LineSeriesPixels,
  type PixelPoint,
} from "@/utils/dashboard/lineSeriesAtPoint";

echarts.use([
  TitleComponent,
  TooltipComponent,
  GridComponent,
  ToolboxComponent,
  DatasetComponent,
  LegendComponent,
  PolarComponent,
  VisualMapComponent,
  DataZoomComponent,
  MarkLineComponent,
  MarkAreaComponent,
  GraphicComponent,
  AriaComponent,
  BarChart,
  LineChart,
  CustomChart,
  GaugeChart,
  PieChart,
  ScatterChart,
  HeatmapChart,
  SankeyChart,
  TreeChart,
  GraphChart,
  PictorialBarChart,
  TreemapChart,
  SunburstChart,
  FunnelChart,
  BoxplotChart,
  LabelLayout,
  UniversalTransition,
  CanvasRenderer,
  SVGRenderer,
]);

// Right-click reads a y-axis value, so only cartesian series types can answer it
const CONTEXT_MENU_SERIES_TYPES = ["bar", "line", "scatter"];

interface LineSeriesOption {
  type?: string;
  name?: string;
  stack?: string;
  step?: string | boolean;
  smooth?: boolean | number;
  connectNulls?: boolean;
  data?: unknown;
}

interface ChartOptionLike {
  series?: unknown;
  legend?: unknown;
}

// A line datum is `[x, y]`, `{ value: [x, y] }`, or a bare y on a category axis.
const datumValue = (datum: unknown, dataIndex: number): (string | number)[] => {
  if (Array.isArray(datum)) return datum;
  const inner = (datum as { value?: unknown } | null)?.value;
  if (Array.isArray(inner)) return inner;
  return [dataIndex, (inner ?? datum) as string | number];
};

/** A datum the line does not draw: missing, or with no finite y (PromQL sends "NaN" samples). */
const isGap = (datum: unknown): boolean => {
  const y = datum === null || datum === undefined ? null : datumValue(datum, 0)[1];
  return y === null || y === undefined || y === "" || !Number.isFinite(Number(y));
};

// A name missing from a legend selection is shown.
const sameLegendSelection = (a: Record<string, boolean>, b: Record<string, boolean> = {}) =>
  [...Object.keys(a), ...Object.keys(b)].every(
    (name) => (a[name] !== false) === (b[name] !== false),
  );

// Equal conversion inputs rebuild the same formatters, so functions compare by source.
const optionJson = (value: unknown) =>
  JSON.stringify(value, (_key, v) => (typeof v === "function" ? String(v) : v));

// Overlaid refresh data keeps the old points' times as ISO strings and gives new points Dates.
const sameDatum = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (a instanceof Date || b instanceof Date) {
    return new Date(a as Date).getTime() === new Date(b as Date).getTime();
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((value, index) => sameDatum(value, b[index]));
  }
  if (typeof a === "number" && typeof b === "number") return Number.isNaN(a) && Number.isNaN(b);
  return (
    !!a && !!b && typeof a === "object" && typeof b === "object" && optionJson(a) === optionJson(b)
  );
};

// What a full draw shows besides the points, taken then: nested objects may be changed in place later.
interface DrawnOptions {
  source: any;
  options: any;
  inputs: string;
  settings: string;
  graphic: string;
}

// Formatters capture values their source does not show, so only options signed with their inputs get a record.
const recordDrawn = (source: any, options: any, inputs: unknown): DrawnOptions | null => {
  if (typeof inputs !== "string" || !Array.isArray(options?.series)) return null;
  try {
    const settings = optionJson({
      ...options,
      series: options.series.map((series: any) => ({ ...series, data: undefined })),
      graphic: undefined,
    });
    return { source, options, inputs, settings, graphic: optionJson(options.graphic ?? null) };
  } catch {
    return null;
  }
};

// Points in a shared array may have been changed in place since the draw, so only new arrays compare.
const sameSeriesData = (next: any[], drawn: any[]) =>
  next.length === drawn.length &&
  next.every(
    (series, index) =>
      Array.isArray(series?.data) &&
      series.data !== drawn[index]?.data &&
      sameDatum(series.data, drawn[index]?.data),
  );

// Interactive state that lives only in the ECharts instance, kept while an off-screen chart is released.
interface ReleasedChartState {
  legend: (Record<string, boolean> | undefined)[];
  dataZoom: { index: number; start: number; end: number }[];
  visualMap: { index: number; selected: unknown }[];
}

// Re-creating a released chart costs an init and a full draw, so a scroll back pays one per frame.
const recreateQueue = new Map<() => void, Element>();
let recreateFrame = 0;
// A long jump queues panels it only passed as well, so the ones on screen are picked first.
const nearestRecreate = () => {
  let nearest: (() => void) | undefined;
  let nearestGap = Infinity;
  for (const [task, box] of recreateQueue) {
    const { top, bottom } = box.getBoundingClientRect();
    const gap = Math.max(0, top - window.innerHeight, -bottom);
    if (gap < nearestGap) [nearest, nearestGap] = [task, gap];
  }
  return nearest;
};
const runNextRecreate = () => {
  recreateFrame = 0;
  const next = nearestRecreate();
  if (!next) return;
  recreateQueue.delete(next);
  next();
  if (recreateQueue.size) recreateFrame = requestAnimationFrame(runNextRecreate);
};
const queueRecreate = (task: () => void, box: Element) => {
  recreateQueue.set(task, box);
  if (!recreateFrame) recreateFrame = requestAnimationFrame(runNextRecreate);
};

// Print waits for no frame, and a chart that never finishes (a moving layout) must not hold it up.
const PRINT_DRAW_LIMIT_MS = 1000;

// The dashboard scrolls inside an element, and an IntersectionObserver margin only widens its root.
const scrollRootOf = (el: Element): Element | null => {
  for (let node = el.parentElement; node; node = node.parentElement) {
    if (/(auto|scroll|overlay)/.test(getComputedStyle(node).overflowY)) return node;
  }
  return null;
};

export default defineComponent({
  name: "ChartRenderer",
  emits: [
    "updated:chart",
    "click",
    "updated:dataZoom",
    "error",
    "mouseover",
    "mousemove",
    "mouseout",
    "contextmenu",
    "domcontextmenu",
    "finished",
    "painted",
  ],
  props: {
    data: {
      required: true,
      type: Object,
      default: () => ({ options: {} }),
    },
    renderType: {
      type: String,
      default: "canvas",
    },
    height: {
      type: String,
      default: "100%",
    },
    /** Accessible name of the chart, normally the panel title. */
    label: {
      type: String as unknown as PropType<I18nText | undefined>,
      default: undefined,
    },
    /** Name the line under a right-click that hit no symbol, so the alert can tell which query was meant. */
    findLineOnContextMenu: {
      type: Boolean,
      default: false,
    },
    /** A right-click on a bar, line or scatter chart opens the alert menu; off, the browser keeps its own menu. */
    contextMenuAlert: {
      type: Boolean,
      default: true,
    },
    /** A right-click on a data point of any chart opens the point menu, and carries the point. */
    contextMenuPoints: {
      type: Boolean,
      default: false,
    },
  },
  setup(props: any, { emit }) {
    const chartRef: any = ref(null);
    const chartId = `chart-${useId()}`;
    let chart: any;
    // A hover reset restores only a chart the hover sync drew on; a restore restarts its paint.
    let hoverSyncDrawn = false;
    // The options the watcher last drew, and whether only their graphic was merged since a full draw.
    let drawn: DrawnOptions | null = null;
    let graphicMerged = false;
    // Work resumed after an await must not re-add what unmount already released.
    let unmounted = false;
    // chart.getOption() deep-clones the whole option, too slow to call on every crosshair move.
    let cachedSeries: any[] | null = null;
    const syncCachedSeries = (options: any) => {
      const series = options?.series;
      cachedSeries = Array.isArray(series) && series.length > 0 ? series : null;
    };
    const currentSeries = () => cachedSeries ?? (chart?.getOption()?.series as any[] | undefined);
    const store = useStore();
    const { isDark } = useTheme();

    const cleanupChart = () => {
      // Remove all event listeners from chart
      chart?.off("mousemove");
      chart?.off("mouseout");
      chart?.off("globalout");
      chart?.off("legendselectchanged");
      chart?.off("highlight");
      chart?.off("dataZoom");
      chart?.off("click");
      chart?.off("mouseover");
      chart?.off("contextmenu");
      chart?.off("mousedown");
      chart?.getZr().off("mousemove", reportPointerTime);
      chart?.getZr().off("mouseup", keepDroppedNode);

      //dispose
      if (chart) {
        chart.dispose();
      }

      chart = null;
      hoverSyncDrawn = false;
      drawn = null;
      graphicMerged = false;
      cachedSeries = null;
    };

    // ECharts redraws the whole chart on resize even at the same size, and every new option resizes first.
    const resizeToBox = () => {
      const box = chartRef.value;
      if (
        box &&
        chart?.getWidth?.() === box.clientWidth &&
        chart?.getHeight?.() === box.clientHeight
      )
        return;
      chart?.resize();
    };

    const windowResizeEventCallback = throttle(
      async () => {
        try {
          await nextTick();
          await nextTick();
          resizeToBox();
          applySvgPrintViewBox();
        } catch (e) {
          console.error("Error during resizing", e);
        }
      },
      100,
      { leading: true, trailing: true },
    );

    // print-only: viewBox lets print CSS scale the SVG to the narrower page instead of clipping it (ECharts' SVG renderer omits it)
    const applySvgPrintViewBox = () => {
      if (!store.state.printMode || props.renderType !== "svg") return;
      const svg = chartRef.value?.querySelector("svg");
      const w = Number(svg?.getAttribute("width"));
      const h = Number(svg?.getAttribute("height"));
      if (svg && w > 0 && h > 0) svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
    };

    // currently hovered series state
    const hoveredSeriesState: any = inject("hoveredSeriesState", null);

    const DEBOUNCE_TIMEOUT = 350;

    // Create a stable throttled function that persists between renders
    const throttledSetHoveredSeriesName = throttle((name: string) => {
      hoveredSeriesState?.value?.setHoveredSeriesName(name);
    }, DEBOUNCE_TIMEOUT);

    // Create a stable throttled function that persists between renders
    const throttledSetHoveredSeriesIndex = throttle((arg1, arg2, arg3, arg4) => {
      hoveredSeriesState?.value?.setIndex(arg1, arg2, arg3, arg4);
    }, DEBOUNCE_TIMEOUT);

    const mouseHoverEffectFn = (params: any) => {
      // if chart type is pie then set seriesName and seriesIndex from data and dataIndex
      // seriesName and seriesIndex will used in the same function
      if (params?.componentSubType === "pie") {
        params.seriesName = params?.data?.name;
        params.seriesIndex = params?.dataIndex;
      }

      // These series are not lines to single out, and unnamed heatmaps share ECharts' default name.
      if (
        ["sankey", "heatmap", "treemap", "sunburst", "funnel", "graph"].includes(
          params?.componentSubType,
        )
      ) {
        params.seriesName = "";
        params.seriesIndex = -1;
      }

      // Use the throttled function to update the state
      throttledSetHoveredSeriesName(params?.seriesName ?? "");

      // Below logic is to scroll legend upto current series index
      // which creates wrong legend highlight issue in tooltip
      // so commented out
      // scroll legend upto current series index
      // const legendOption = chart?.getOption()?.legend[0];
      // if (legendOption) {
      // legendOption.scrollDataIndex = params?.seriesIndex || 0;
      // chart?.setOption({ legend: [legendOption] });
      // chart?.dispatchAction({
      //   type: "legendScroll",
      //   scrollDataIndex: params?.seriesIndex || 0,
      //   legendId: params?.seriesId,
      // });
      // }
    };

    const mouseOutEffectFn = () => {
      // reset current hovered series name in state
      throttledSetHoveredSeriesName("");
    };

    // A pie legend that shows percents reads its selection from the source option, so keep it in step.
    const syncPieLegendSelection = (selected: Record<string, boolean>) => {
      const sourceOptions = toRaw(props.data?.options);
      if (sourceOptions?.legend?.selected && sourceOptions.series?.[0]?.type === "pie") {
        sourceOptions.legend.selected = selected;
      }
    };

    const legendSelectChangedFn = (params: any) => {
      const showsAll = Object.values(params.selected).every((value: any) => value === false);
      // check if all series are selected (all will be false)
      if (showsAll) {
        // set all series to true
        Object.keys(params.selected).forEach((name: any) => {
          params.selected[name] = true;
        });

        // select only selected series
      } else {
        // set all false except selected series
        Object.keys(params.selected).forEach((name: any) => {
          params.selected[name] = params.name === name ? true : false;
        });
      }

      const series = props.data?.options?.series ?? [];
      // A series left out of the legend has no entry to toggle, so it follows the series it overlays.
      for (const entry of series) {
        if (entry?._legendFollows !== undefined) {
          params.selected[entry.name] = params.selected[entry._legendFollows] !== false;
        } else if (entry?._hiddenFromLegend) {
          // ECharts leaves it out of the selection map, so without this it stays drawn beside an isolated series.
          params.selected[entry.name] = showsAll;
        }
        // A series an override hides from the chart shows only while it is the one isolated.
        if (entry?._hiddenFromChart && (showsAll || params.name !== entry.name)) {
          params.selected[entry.name] = false;
        }
      }

      syncPieLegendSelection({ ...params.selected });

      // get legend
      const legendOption = chart?.getOption()?.legend[0];

      if (legendOption) {
        // set selected array
        legendOption.selected = params.selected;

        // A series hidden since the first render has marker data ECharts never built; a lazy update
        // lets the click's own highlight blur it and throw, which leaves the chart deaf to clicks.
        const lazyUpdate = !series.some((entry: any) => entry?._hiddenFromChart);
        chart?.setOption({ legend: [legendOption] }, { lazyUpdate });
      }
    };

    // restore chart and select datazoom button
    const legendSelection = (): Record<string, boolean> | undefined =>
      chart?.getOption()?.legend?.[0]?.selected;

    const restoreChart = () => {
      // A released chart has nothing to restore, and the pie sync below would wipe its kept selection.
      if (!chart) return;
      hoverSyncDrawn = false;
      // Restore rebuilds from the last full option, which lacks the legend clicks merged in since.
      const selected = legendSelection();
      chart?.dispatchAction({
        type: "restore",
      });
      // A restore rebuilds from the last full option, so a graphic merged since is put back too.
      if (graphicMerged) {
        chart?.setOption({ graphic: drawn?.options.graphic ?? [] }, { replaceMerge: ["graphic"] });
      }
      const restored = legendSelection();
      const reapply = !!selected && !sameLegendSelection(selected, restored);
      if (reapply) chart?.setOption({ legend: [{ selected }] }, { lazyUpdate: true });
      syncPieLegendSelection({ ...((reapply ? selected : restored) ?? {}) });
      // we need that toolbox datazoom button initially selected
      chart?.dispatchAction({
        type: "takeGlobalCursor",
        key: "dataZoomSelect",
        dataZoomSelectActive: true,
      });
    };

    // Rows a panel scrolled to, kept across re-renders; only panels whose extras flag rowScroll set it.
    let lastRowWindow: RowWindow | null = null;
    const isRowScrollZoom = (ids: unknown[]) =>
      !!props.data?.extras?.rowScroll &&
      ids.length > 0 &&
      ids.every((id) => STATE_TIMELINE_ROW_ZOOM_IDS.includes(id as string));
    const noteRowWindow = (window: RowWindow | null) => {
      if (!window) return;
      lastRowWindow = window;
      props.data?.extras?.setRowWindow?.(window.start, window.end);
    };
    const keepRowWindow = (options: Record<string, unknown>) => {
      if (!props.data?.extras?.rowScroll) return options;
      const kept = withRowWindow(options, lastRowWindow);
      noteRowWindow(readRowWindow(kept));
      return kept;
    };

    // Graph nodes the user dragged, kept across re-renders; only node graphs (extras.nodeGraph) set it.
    const movedNodes: MovedNodes = new Map();
    let movedNodesLayout: unknown;
    let pressedNode: { seriesIndex: number; dataIndex: number; name: string; at: number[] } | null =
      null;
    const keepMovedNodes = (options: Record<string, unknown>) => {
      const graph = props.data?.extras?.nodeGraph;
      // Another chart type or layout places every node afresh.
      if (graph?.layout !== movedNodesLayout) {
        movedNodes.clear();
        movedNodesLayout = graph?.layout;
      }
      return graph && movedNodes.size ? graph.placeNodes(options, movedNodes) : options;
    };
    const nodesOf = (seriesIndex: number) =>
      chart?.getModel()?.getSeriesByIndex(seriesIndex)?.getData();
    const pressNode = (params: ECElementEvent) => {
      const { seriesIndex, dataIndex, name } = params;
      const at: number[] | undefined =
        props.data?.extras?.nodeGraph && params.dataType === "node" && seriesIndex !== undefined
          ? nodesOf(seriesIndex)?.getItemLayout(dataIndex)
          : undefined;
      pressedNode =
        at && seriesIndex !== undefined ? { seriesIndex, dataIndex, name, at: [...at] } : null;
    };
    // A restore or resize redraws from the options, so the drop must be written into them.
    const keepDroppedNode = () => {
      const pressed = pressedNode;
      pressedNode = null;
      const nodes = pressed && nodesOf(pressed.seriesIndex);
      // A refresh during the drag redraws the nodes, so the index may now be another node's.
      if (!pressed || nodes?.getName(pressed.dataIndex) !== pressed.name) return;
      const at = nodes.getItemLayout(pressed.dataIndex);
      if (!at || (at[0] === pressed.at[0] && at[1] === pressed.at[1])) return;
      movedNodes.set(pressed.name, [at[0] / chart.getWidth(), at[1] / chart.getHeight()]);
      chart?.setOption(chartOptions(props.data?.options || {}), {
        notMerge: true,
        lazyUpdate: true,
      });
    };

    const reportPointerTime = (event: { offsetX: number }) => {
      const report = props.data?.extras?.setPointerTime;
      if (!report || !chart) return;
      report(Number(chart.convertFromPixel({ xAxisIndex: 0 }, event.offsetX)));
    };

    // Registered before setOption, so it runs ahead of the tooltip's own zr handler and the tooltip reads this move's time.
    const trackPointer = () => chart?.getZr().on("mousemove", reportPointerTime);

    // Every setOption rebuilds the chart, so a non-zero duration replays the grow-in on each refresh, time change and return.
    const chartOptions = (options: Record<string, unknown>) =>
      withChartFont(
        withLineStrokeEvents(
          {
            aria: { enabled: !props.label },
            ...withoutEntrance(keepRowWindow(keepMovedNodes(options))),
          },
          props.findLineOnContextMenu,
        ),
      );

    // The data point nearest the cursor along x, for a right-click on a line's stroke between points.
    const nearestDataIndex = (seriesIndex: number, data: unknown[], cursorX: number) => {
      const xAt = (dataIndex: number) => {
        if (isGap(data[dataIndex])) return null;
        const pixel = chart?.convertToPixel(
          { seriesIndex },
          datumValue(data[dataIndex], dataIndex),
        );
        return Array.isArray(pixel) && Number.isFinite(pixel[0]) ? Number(pixel[0]) : null;
      };
      return nearestIndexByX(data.length, cursorX, xAt);
    };

    // The stroke has no data point of its own, so the threshold is read at the cursor.
    const handleLineStrokeContextMenu = (params: LineStrokeEvent) => {
      const event = params.event?.event;
      const series = (chart?.getOption()?.series as LineSeriesOption[] | undefined)?.[
        params.seriesIndex
      ];
      const data = Array.isArray(series?.data) ? series.data : [];
      const cursorX = Number(params.event?.offsetX);
      const dataIndex = nearestDataIndex(params.seriesIndex, data, cursorX);
      // The series' own grid, so a trellis subplot reads its own axis.
      const point = chart?.convertFromPixel({ seriesIndex: params.seriesIndex }, [
        cursorX,
        params.event?.offsetY,
      ]);
      // A stacked line is drawn at the stack total, so its own value is read at the nearest point instead.
      const value = series?.stack
        ? dataIndex === undefined
          ? NaN
          : Number(datumValue(data[dataIndex], dataIndex)[1])
        : Array.isArray(point)
          ? Number(point[1])
          : NaN;
      if (!event || !Number.isFinite(value) || !props.contextMenuAlert) return;
      event.preventDefault();
      event.stopPropagation();
      emit("domcontextmenu", {
        x: event.clientX,
        y: event.clientY,
        value,
        seriesIndex: params.seriesIndex,
        dataIndex,
      });
    };

    // A bar gauge draws each row at its 0-1 fill against a row axis, so an alert reads the row's own value.
    const isBarGauge = () => props.data?.chartType === "bar-gauge";

    // Handle ECharts contextmenu event when clicking on data points
    const handleContextMenu = (params: any) => {
      if (isLineStrokeEvent(params)) {
        handleLineStrokeContextMenu(params);
        return;
      }
      // Get chart type from the first series
      const chartType = chart?.getOption()?.series?.[0]?.type;
      const alertable =
        props.contextMenuAlert && !!chartType && CONTEXT_MENU_SERIES_TYPES.includes(chartType);
      // A data point of any chart can open the point menu; elsewhere the browser keeps its own menu.
      const isPoint = props.contextMenuPoints && (params?.componentType ?? "series") === "series";
      if (!alertable && !isPoint) return;

      // Prevent default context menu
      const event = params.event?.event;
      if (event) {
        event.preventDefault();
        event.stopPropagation();
      }

      if (!alertable) {
        emit("domcontextmenu", {
          x: event?.clientX ?? 0,
          y: event?.clientY ?? 0,
          value: NaN,
          seriesIndex: params.seriesIndex,
          dataIndex: params.dataIndex,
          alertable: false,
          point: params,
        });
        return;
      }

      // Extract data point value
      let dataPointValue = null;

      // For bar and line charts, get the value from the data
      if (isBarGauge()) {
        dataPointValue = params.data?.rawValue;
      } else if (params.value !== undefined && params.value !== null) {
        // For array format [x, y], take y value
        if (Array.isArray(params.value)) {
          dataPointValue = params.value[1] !== undefined ? params.value[1] : params.value[0];
        } else {
          dataPointValue = params.value;
        }
      } else if (params.data !== undefined && params.data !== null) {
        // Alternative data format
        if (Array.isArray(params.data)) {
          dataPointValue = params.data[1] !== undefined ? params.data[1] : params.data[0];
        } else if (typeof params.data === "object" && params.data.value !== undefined) {
          dataPointValue = params.data.value;
        } else {
          dataPointValue = params.data;
        }
      }

      // Only emit if we have a valid data point value
      if (
        dataPointValue !== null &&
        dataPointValue !== undefined &&
        !isNaN(Number(dataPointValue))
      ) {
        emit("contextmenu", {
          x: event?.clientX || 0,
          y: event?.clientY || 0,
          value: Number(dataPointValue),
          seriesName: params.seriesName,
          dataIndex: params.dataIndex,
          seriesIndex: params.seriesIndex,
        });

        emit("domcontextmenu", {
          x: event.clientX,
          y: event.clientY,
          value: Number(dataPointValue),
          seriesIndex: params.seriesIndex,
          dataIndex: params.dataIndex,
          ...(props.contextMenuPoints ? { point: params } : {}),
        });
      } else if (isPoint) {
        // No number for an alert threshold, but the point can still be explored.
        emit("domcontextmenu", {
          x: event?.clientX ?? 0,
          y: event?.clientY ?? 0,
          value: NaN,
          seriesIndex: params.seriesIndex,
          dataIndex: params.dataIndex,
          alertable: false,
          point: params,
        });
      }
    };

    const linePixels = (cursor: PixelPoint, option: ChartOptionLike): LineSeriesPixels[] => {
      const series = (Array.isArray(option.series) ? option.series : []) as LineSeriesOption[];
      // Off-stroke clicks only: a stacked, step, smooth or null-bridging line is not straight segments between neighbours.
      if (
        series.some(
          (entry) =>
            entry?.type === "line" &&
            (entry.stack || entry.step || entry.smooth || entry.connectNulls),
        )
      )
        return [];
      const legends = (Array.isArray(option.legend) ? option.legend : []) as {
        selected?: Record<string, boolean>;
      }[];
      const legendOff = (name: string | undefined) =>
        name !== undefined && legends.some((legend) => legend?.selected?.[name] === false);
      return series.flatMap((entry, seriesIndex) => {
        const data = entry?.data;
        if (entry?.type !== "line" || !Array.isArray(data) || legendOff(entry.name)) return [];
        const pixelOf = (value: (string | number)[]) => {
          const pixel = chart?.convertToPixel({ seriesIndex }, value);
          return Array.isArray(pixel) && pixel.every(Number.isFinite)
            ? (pixel as PixelPoint)
            : null;
        };
        // A merged x-axis leaves bare nulls whose x is unknown, so the search steps over them.
        const xAt = (dataIndex: number) =>
          isGap(data[dataIndex])
            ? null
            : (pixelOf(datumValue(data[dataIndex], dataIndex))?.[0] ?? null);
        const nearby = indexesNearX(data.length, cursor[0], xAt);
        if (!nearby) return [];
        const points: (PixelPoint | null)[] = [];
        for (let dataIndex = nearby[0]; dataIndex <= nearby[1]; dataIndex++) {
          const datum = data[dataIndex];
          points.push(isGap(datum) ? null : pixelOf(datumValue(datum, dataIndex)));
        }
        return [{ seriesIndex, offset: nearby[0], points }];
      });
    };

    // The series lookup only refines the menu; a failure must not cost the user the menu itself.
    const lineSeriesHit = (pixelPoint: PixelPoint, option: ChartOptionLike) => {
      try {
        return lineSeriesAtPoint(pixelPoint, linePixels(pixelPoint, option));
      } catch {
        return null;
      }
    };

    const HOVER_OVERLAYS = ".o2-echarts-tooltip, .o2-exemplar-card";

    // Entering the tooltip or exemplar card keeps the hover; a reset restores, and so repaints, every panel.
    const onChartMouseLeave = (event: MouseEvent) => {
      const overlay = (event?.relatedTarget as Element | null)?.closest?.(HOVER_OVERLAYS);
      if (overlay) {
        followOverlayLeave(overlay);
        return;
      }
      hoveredSeriesState?.value?.setIndex(-1, -1, -1, null);
    };

    // The overlays are teleported out of the chart, so leaving one for anywhere but the chart is leaving the chart.
    const followOverlayLeave = (overlay: Element) => {
      overlay.addEventListener(
        "mouseleave",
        (event) => {
          const to = (event as MouseEvent).relatedTarget as Node | null;
          if (to && chartRef.value?.contains(to)) return;
          onChartMouseLeave(event as MouseEvent);
        },
        { once: true },
      );
    };

    const cursorPixel = (event: MouseEvent): PixelPoint | null => {
      const rect = chartRef.value?.getBoundingClientRect();
      return rect ? [event.clientX - rect.left, event.clientY - rect.top] : null;
    };

    // A dial is its disc plus its title line, which may run past the disc up to the title's width.
    // Both are placed as ECharts' GaugeView places them.
    const dialContains = (dial: any, [x, y]: PixelPoint): boolean => {
      const width = chart.getWidth();
      const height = chart.getHeight();
      const length = (value: string | number, whole: number) =>
        echarts.number.parsePercent(value, whole);
      const radius = length(dial.get("radius"), Math.min(width, height) / 2);
      const dx = x - length(dial.get("center")[0], width);
      const dy = y - length(dial.get("center")[1], height);
      const title = dial.getData().getItemModel(0).getModel("title");
      const [titleX, titleY] = title.get("offsetCenter");
      const onTitle =
        Math.abs(dx - length(titleX, radius)) <= Number(title.get("width")) / 2 &&
        Math.abs(dy - length(titleY, radius)) <= Number(title.get("fontSize")) / 2;
      return Math.hypot(dx, dy) <= radius || onTitle;
    };

    // A silent gauge only overlays a dial, with the same disc and title line.
    const dialAt = (pixel: PixelPoint) =>
      chart
        .getModel()
        .getSeriesByType("gauge")
        .find((dial: any) => !dial.get("silent") && dialContains(dial, pixel));

    // A dial's value and title are silent text, so a right-click inside the dial stands in for one on its arc.
    const openDialPointMenu = (event: MouseEvent): boolean => {
      const pixel = cursorPixel(event);
      const drawing: HTMLElement | undefined = chart?.getZr().painter.getViewportRoot();
      // The tooltip can be entered and sits over the dial; a right-click there is for copying its text.
      const dial = pixel && drawing?.contains(event.target as Node) ? dialAt(pixel) : null;
      if (!pixel || !dial) return false;
      handleContextMenu({
        ...dial.getDataParams(0),
        event: { event, offsetX: pixel[0], offsetY: pixel[1] },
        type: "contextmenu",
      });
      return true;
    };

    const openBarGaugeRowAlert = (event: MouseEvent, option: any) => {
      const pixel = cursorPixel(event);
      const point = pixel ? chart?.convertFromPixel({ gridIndex: 0 }, pixel) : null;
      const row = Array.isArray(point)
        ? point[option?.yAxis?.[0]?.type === "category" ? 1 : 0]
        : -1;
      const value = (option?.series ?? [])
        .map((series: any) => series?.data?.[row]?.rawValue)
        .find((rawValue: unknown) => rawValue !== undefined);
      // No row under the cursor has no threshold to offer, so the browser keeps its own menu.
      if (typeof value !== "number") return;
      event.preventDefault();
      event.stopPropagation();
      emit("domcontextmenu", { x: event.clientX, y: event.clientY, value });
    };

    // Handle native DOM contextmenu event for alert creation
    // This handles right-clicks anywhere on the chart (including empty space)
    const handleNativeContextMenu = async (event: MouseEvent) => {
      if (props.contextMenuPoints && openDialPointMenu(event)) return;
      // Empty space opens only the alert menu; without it the browser keeps its own menu.
      if (!props.contextMenuAlert) return;
      // Get chart type from the first series
      await nextTick();
      const option = chart?.getOption();
      const chartType = option?.series?.[0]?.type;

      if (!chartType || !CONTEXT_MENU_SERIES_TYPES.includes(chartType)) {
        return;
      }
      if (isBarGauge()) {
        openBarGaugeRowAlert(event, option);
        return;
      }

      // Prevent default browser context menu
      event.preventDefault();
      event.stopPropagation();

      try {
        // Get the chart container's bounding rect to calculate relative position
        const chartContainer = chartRef.value;
        if (!chartContainer || !chart) {
          return;
        }

        const rect = chartContainer.getBoundingClientRect();
        const pixelPoint = [event.clientX - rect.left, event.clientY - rect.top];

        // Convert pixel coordinates to data values using the chart's coordinate system
        const pointInGrid = chart.convertFromPixel({ gridIndex: 0 }, pixelPoint);

        if (pointInGrid && Array.isArray(pointInGrid) && pointInGrid.length >= 2) {
          const yAxisValue = pointInGrid[1]; // Y-axis value at cursor position

          // Emit domcontextmenu event for alert creation
          if (yAxisValue !== null && yAxisValue !== undefined && !isNaN(Number(yAxisValue))) {
            // A click just off a straight line still names it; a click on any stroke arrives as a line-stroke event.
            const hit = props.findLineOnContextMenu
              ? lineSeriesHit(pixelPoint as PixelPoint, option ?? {})
              : null;
            // A trellis subplot past the first has its own axis, so a named line is read on it.
            const ownPoint = hit
              ? chart.convertFromPixel({ seriesIndex: hit.seriesIndex }, pixelPoint)
              : null;
            const ownValue = Array.isArray(ownPoint) ? Number(ownPoint[1]) : NaN;
            emit("domcontextmenu", {
              x: event.clientX,
              y: event.clientY,
              value: Number.isFinite(ownValue) ? ownValue : Number(yAxisValue),
              ...(hit ?? {}),
            });
          }
        }
      } catch (error) {
        console.warn("Could not convert pixel to data point:", error);
      }
    };

    // The data each full setOption drew, so `painted` reports a frame of the current data, never an older one.
    let paintPending: unknown = null;
    const awaitPaint = () => {
      paintPending = props.data;
    };
    const onRendered = () => {
      if (!paintPending || paintPending !== props.data) return;
      paintPending = null;
      emit("painted");
    };

    const chartInitialSetUp = () => {
      chart?.on("rendered", onRendered);
      chart?.on("mousedown", pressNode);
      chart?.getZr().on("mouseup", keepDroppedNode);
      chart?.on("mousemove", (params: any) => {
        if (isLineStrokeEvent(params)) return;
        emit("mousemove", params);
        mouseHoverEffectFn(params);
      });
      chart?.on("mouseout", (params: any) => {
        if (isLineStrokeEvent(params)) return;
        emit("mouseout", params);
        mouseOutEffectFn();
      });

      chart?.on("globalout", () => {
        mouseOutEffectFn();
        // flush any pending throttled calls to ensure immediate reset
        throttledSetHoveredSeriesIndex.flush();
        throttledSetHoveredSeriesName.flush();
      });

      chart?.on("legendselectchanged", legendSelectChangedFn);
      chart?.on("contextmenu", handleContextMenu);
      chart?.on("highlight", (params: any) => {
        // reset hovered series name on downplay
        // hoveredSeriesState?.value?.setHoveredSeriesName("");

        // downplay event will only called by currently hovered panel else it will go into infinite loop
        // and chart must be timeseries chart
        if (
          props.data.extras?.panelId == hoveredSeriesState?.value?.panelId &&
          props?.data?.extras?.isTimeSeries === true &&
          !props.data.extras?.heatmapTimeAxis
        ) {
          const seriesIndex = params?.batch?.[0]?.seriesIndex;
          const dataIndex = Math.max(params?.batch?.[0]?.dataIndex, 0);

          // set current hovered series name in state
          const datum = currentSeries()?.[seriesIndex]?.data?.[dataIndex];
          if (datum) {
            throttledSetHoveredSeriesIndex(
              dataIndex,
              seriesIndex,
              props?.data?.extras?.panelId || -1,
              datum[0],
            );
          }
        }
      });

      //on dataZoom emit an event of start x and end x
      chart?.on("dataZoom", function (params: any) {
        const zoomIds = params?.batch
          ? params.batch.map((item: any) => item?.dataZoomId)
          : [params?.dataZoomId];
        // Scrolling rows moves the y axis only; it must never become a dashboard time range.
        if (isRowScrollZoom(zoomIds)) {
          noteRowWindow(rowWindowFromEvent(props.data?.options, params?.batch?.[0] ?? params));
          return;
        }
        //if batch then emit dataZoom event
        if (params?.batch) {
          // A heatmap zooms by category index, which only its columns can turn into times.
          const heatmapRange = heatmapZoomRange(
            props.data?.extras?.heatmapTimeAxis,
            params.batch[0]?.startValue,
            params.batch[0]?.endValue,
          );
          emit(
            "updated:dataZoom",
            heatmapRange ?? {
              start: params?.batch[0]?.startValue || 0,
              end: params?.batch[0]?.endValue || 0,
              start1: params?.batch[1]?.startValue || 0,
              end1: params?.batch[1]?.endValue || 0,
            },
          );
          const rows = lastRowWindow;
          restoreChart();
          // Restore also rewinds the rows, so the scrolled window is put back.
          if (rows && props.data?.extras?.rowScroll) {
            chart?.dispatchAction({
              type: "dataZoom",
              batch: STATE_TIMELINE_ROW_ZOOM_IDS.filter((id) =>
                props.data.options?.dataZoom?.some((zoom: any) => zoom?.id === id),
              ).map((dataZoomId: string) => ({
                dataZoomId,
                startValue: rows.start,
                endValue: rows.end,
              })),
            });
          }
        }
        //else if daatazoom then emit dataZoom event
        else if (chart?.getOption()?.dataZoom) {
          emit("updated:chart", {
            start: chart?.getOption()?.dataZoom[0]?.startValue || 0,
            end: chart?.getOption()?.dataZoom[0]?.endValue || 0,
          });
        }
      });
      chart?.on("click", function (params: any) {
        if (isLineStrokeEvent(params)) return;
        emit("click", params);
      });

      chart?.on("mouseover", function (params: any) {
        if (isLineStrokeEvent(params)) return;
        emit("mouseover", params);
        const heatmapTime = heatmapHoverTime(props.data?.extras?.heatmapTimeAxis, params);
        if (
          heatmapTime !== undefined &&
          props.data.extras?.panelId === hoveredSeriesState?.value?.panelId
        ) {
          // The column, so a panel on the same time grid finds the instant at that index directly.
          throttledSetHoveredSeriesIndex(
            Number(params.value[0]),
            params.seriesIndex,
            props.data.extras.panelId || -1,
            heatmapTime,
          );
        }
      });

      chart?.on("finished", () => {
        emit("finished");
      });

      window.removeEventListener("resize", windowResizeEventCallback);
      window.addEventListener("resize", windowResizeEventCallback);

      // we need that toolbox datazoom button initially selected
      chart?.dispatchAction({
        type: "takeGlobalCursor",
        key: "dataZoomSelect",
        dataZoomSelectActive: true,
      });

      applySvgPrintViewBox();
    };

    // dispatch tooltip action for all charts
    watch(
      () => [
        hoveredSeriesState?.value?.seriesIndex,
        hoveredSeriesState?.value?.dataIndex,
        hoveredSeriesState?.value?.panelId,
      ],
      () => {
        const hoveredPanelId = hoveredSeriesState?.value?.panelId;
        if (hoveredPanelId != -1 && hoveredPanelId == props?.data?.extras?.panelId) {
          hoverSyncDrawn = true;
        }
        // if hovered series is not same as currently hovered series
        // and hovered series is not -1
        // and chart is time series
        const followsHoveredPanel =
          isChartVisible &&
          props?.data?.extras?.panelId &&
          props?.data?.extras?.panelId != hoveredSeriesState?.value?.panelId &&
          hoveredSeriesState?.value?.panelId != -1 &&
          props?.data?.extras?.isTimeSeries === true;
        if (followsHoveredPanel) hoverSyncDrawn = true;
        if (followsHoveredPanel && props.data.extras.heatmapTimeAxis) {
          chart?.dispatchAction(
            heatmapSyncPointer(
              props.data.extras.heatmapTimeAxis,
              hoveredSeriesState.value?.hoveredTime,
              (column) => chart?.convertToPixel({ gridIndex: 0 }, [column, 0]),
            ),
          );
        } else if (followsHoveredPanel) {
          const series = currentSeries() ?? [];
          // need to check index should not be greater than series length
          const hoveredSeriesIndex =
            props.data.extras?.crosshairSeriesIndex ??
            (series.length > hoveredSeriesState?.value?.seriesIndex
              ? hoveredSeriesState?.value?.seriesIndex
              : 0);
          let hoveredSeriesDataIndex = hoveredSeriesState?.value?.dataIndex;
          // Panels publish a Date or, in UTC, a zone-less string; a crosshair series compares them as one instant.
          const hoveredTime =
            props.data.extras?.crosshairSeriesIndex != null
              ? new Date(hoveredSeriesState.value?.hoveredTime)
              : hoveredSeriesState.value?.hoveredTime;

          const seriesData = series[hoveredSeriesIndex]?.data;
          // if hovered series dataindex is not there
          // or check hovered time is not at the same index in the current chart (ie if at same index then not need to find nearest index)
          if (
            !seriesData?.[hoveredSeriesDataIndex] ||
            seriesData[hoveredSeriesDataIndex][0] != hoveredTime
          ) {
            hoveredSeriesDataIndex = findNearestIndex(seriesData ?? [], hoveredTime);
          }

          chart?.dispatchAction({
            type: "showTip",
            seriesIndex: hoveredSeriesIndex,
            dataIndex: hoveredSeriesDataIndex,
          });
        }

        // if state is -1 then restore chart
        if (
          hoveredSeriesState.value?.dataIndex == -1 &&
          hoveredSeriesState.value?.seriesIndex == -1 &&
          hoveredSeriesState.value?.panelId == -1 &&
          hoveredSeriesState.value?.hoveredTime == null
        ) {
          // A restore would also reset the scrolled rows, so only the crosshair is cleared.
          if (props.data.extras?.crosshairSeriesIndex != null) {
            chart?.dispatchAction({ type: "updateAxisPointer", currTrigger: "leave" });
          } else if (!pressedNode && hoverSyncDrawn) {
            // A node dragged past the panel's edge leaves the chart mid-drag; a restore would drop it back.
            restoreChart();
            if (props.data?.extras?.heatmapTimeAxis) {
              chart?.dispatchAction({ type: "updateAxisPointer", currTrigger: "leave" });
            }
          }
        }
      },
    );

    watch(
      () => hoveredSeriesState?.value?.hoveredSeriesName,
      () => {
        if (hoveredSeriesState?.value?.hoveredSeriesName) hoverSyncDrawn = true;
        chart?.dispatchAction({
          type: "highlight",
          seriesName: hoveredSeriesState?.value?.hoveredSeriesName,
        });
      },
    );

    // Dashboard grid panels stay mounted once seen, so far off-screen their chart is disposed and re-created.
    const panelsLoadingState: any = inject("variablesAndPanelsDataLoadingState", null);
    let releasePanelId: string | null = null;
    let released = false;
    let farFromViewport = false;
    let optionsChangedWhileReleased = false;
    let releasedState: ReleasedChartState | null = null;
    let drawnForPrint = false;
    let releaseObserver: IntersectionObserver | null = null;
    let recreateObserver: IntersectionObserver | null = null;

    const themedTooltip = (tooltip: any) => ({
      ...tooltip,
      ...(tooltip.textStyle && {
        textStyle: { ...tooltip.textStyle, color: chartColor("--color-tooltip-text") },
      }),
      backgroundColor: chartColor("--color-tooltip-bg"),
      borderColor: chartColor("--color-tooltip-border"),
      borderWidth: 1,
    });

    // ECharts fixes the theme at init, so a theme change needs a fresh instance.
    const rebuildChart = (theme: "dark" | "light") => {
      cleanupChart();
      chart = echarts.init(chartRef.value, theme, {
        renderer: props.renderType,
        devicePixelRatio: currentDevicePixelRatio(),
      });
      syncPixelRatio();
      trackPointer();
      const options = props.data.options || {};
      if (options.tooltip) options.tooltip = themedTooltip(options.tooltip);
      options.animation = false;
      try {
        // Use notMerge flag from data prop if available, otherwise default to true
        const notMerge = props.data?.notMerge !== undefined ? props.data.notMerge : true;
        const lazyUpdate = props.data?.lazyUpdate !== undefined ? props.data.lazyUpdate : true;
        chart?.setOption(chartOptions(options), { lazyUpdate, notMerge });
        syncCachedSeries(options);
        awaitPaint();
        chart?.setOption({ animation: true }, { lazyUpdate: true });
      } catch (e: any) {
        emit("error", {
          message: e,
          code: "",
        });
      }

      chartInitialSetUp();
    };

    watch(
      () => store.state.theme,
      (newTheme) => {
        // A released chart takes the current theme when it is re-created.
        if (released) return;
        rebuildChart(newTheme === "dark" ? "dark" : "light");
      },
    );

    const { pixelated: fractionalPixelRatio, sync: syncPixelRatio } = useChartPixelRatio(
      () => chart,
    );

    // Repairs a chart that ECharts initialized while the element had no
    // layout size (e.g. mounted mid-splitter/flex settle). In that state
    // ECharts creates zero-width canvas layers but may still record the
    // final element size internally, so a plain chart.resize() no-ops as
    // "unchanged" and the chart stays invisible forever. A full re-init on
    // the first real size is the only reliable repair.
    let zeroSizeReinitObserver: ResizeObserver | null = null;
    const reinitWhenSized = () => {
      if (!chartRef.value || zeroSizeReinitObserver) return;
      zeroSizeReinitObserver = new ResizeObserver(() => {
        if (!chartRef.value) {
          zeroSizeReinitObserver?.disconnect();
          zeroSizeReinitObserver = null;
          return;
        }
        if (chartRef.value.clientWidth > 0 && chartRef.value.clientHeight > 0) {
          zeroSizeReinitObserver?.disconnect();
          zeroSizeReinitObserver = null;
          const theme = isDark.value ? "dark" : "light";
          cleanupChart();
          chart = echarts.init(chartRef.value, theme, {
            renderer: props.renderType,
            devicePixelRatio: currentDevicePixelRatio(),
          });
          syncPixelRatio();
          trackPointer();
          chart?.setOption(chartOptions(props?.data?.options || {}), {
            lazyUpdate: true,
            notMerge: true,
          });
          syncCachedSeries(props?.data?.options);
          awaitPaint();
          chartInitialSetUp();
        }
      });
      zeroSizeReinitObserver.observe(chartRef.value);
    };

    // < lg the window resize listener misses container-only size changes (rails collapsing, stacked panes).
    let containerResizeObserver: ResizeObserver | null = null;
    let containerResizeRaf = 0;
    const { lgUp } = useBreakpoint();
    let lastObservedSize = { w: 0, h: 0 };
    const resizeToContainer = () => {
      containerResizeRaf = 0;
      if (!chartRef.value) return;
      const w = chartRef.value.clientWidth;
      const h = chartRef.value.clientHeight;
      if (w > 0 && h > 0 && (w !== lastObservedSize.w || h !== lastObservedSize.h)) {
        lastObservedSize = { w, h };
        chart?.resize();
      }
    };
    const observeContainerResize = () => {
      if (!chartRef.value || containerResizeObserver) return;
      lastObservedSize = {
        w: chartRef.value.clientWidth,
        h: chartRef.value.clientHeight,
      };
      // Coalesced to one resize per frame: drawer and splitter animations notify every frame.
      containerResizeObserver = new ResizeObserver(() => {
        if (lgUp.value) return;
        if (!containerResizeRaf) containerResizeRaf = requestAnimationFrame(resizeToContainer);
      });
      containerResizeObserver.observe(chartRef.value);
    };

    onMounted(async () => {
      try {
        await nextTick();
        await nextTick();
        await nextTick();
        await nextTick();
        await nextTick();
        await nextTick();
        await nextTick();
        if (unmounted) return;
        const theme = isDark.value ? "dark" : "light";
        if (chartRef.value) {
          cleanupChart();
          chart = echarts.init(chartRef.value, theme, {
            renderer: props.renderType,
            devicePixelRatio: currentDevicePixelRatio(),
          });
          syncPixelRatio();
          trackPointer();
          if (chartRef.value.clientWidth === 0 || chartRef.value.clientHeight === 0) {
            reinitWhenSized();
          }
          observeContainerResize();
        }
        chart?.setOption(chartOptions(props?.data?.options || {}), {
          lazyUpdate: true,
          notMerge: true,
        });
        syncCachedSeries(props?.data?.options);
        awaitPaint();
        chartInitialSetUp();
      } catch (e: any) {
        emit("error", {
          message: e,
          code: "",
        });
      }
    });
    onUnmounted(() => {
      unmounted = true;
      // Clean up event listeners
      window.removeEventListener("resize", windowResizeEventCallback);
      windowResizeEventCallback.cancel();

      // Clean up the zero-size re-init observer
      zeroSizeReinitObserver?.disconnect();
      zeroSizeReinitObserver = null;

      containerResizeObserver?.disconnect();
      containerResizeObserver = null;
      cancelAnimationFrame(containerResizeRaf);
      containerResizeRaf = 0;

      // Cancel throttled functions
      throttledSetHoveredSeriesName.cancel();
      throttledSetHoveredSeriesIndex.cancel();

      // Clean up chart instance
      chart?.getZr().off("mousemove", reportPointerTime);
      chart?.getZr().off("mouseup", keepDroppedNode);
      chart?.dispose();
      chart = null;

      // Clear chart reference
      if (chartRef.value) {
        chartRef.value = null;
      }
    });

    // observer for chart visibility
    let isChartVisibleObserver: any;

    // flag for chart visibility
    let isChartVisible: any = false;

    onMounted(() => {
      // chart visibility observer
      isChartVisibleObserver = new IntersectionObserver((entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            // chart is visible
            isChartVisible = true;
          } else {
            // chart is not visible
            isChartVisible = false;
          }
        });
      });

      if (chartRef.value) {
        // observe chart
        isChartVisibleObserver.observe(chartRef.value);
      }
      observeRelease();
    });

    onUnmounted(() => {
      // Never guard on chartRef: Vue nulls template refs before unmounted hooks run.
      isChartVisibleObserver?.disconnect();
      isChartVisibleObserver = null;
      releaseObserver?.disconnect();
      recreateObserver?.disconnect();
      recreateQueue.delete(recreateReleasedChart);
      window.removeEventListener("beforeprint", drawForPrint);
      window.removeEventListener("afterprint", releaseAfterPrint);

      cleanupChart();
    });

    // Retheming paints a copy: a change to the options would drop the state a re-created chart restores.
    const createChart = (retheme = false) => {
      released = false;
      const theme = isDark.value ? "dark" : "light";
      if (chartRef.value) {
        cleanupChart();
        chart = echarts.init(chartRef.value, theme, {
          renderer: props.renderType,
          devicePixelRatio: currentDevicePixelRatio(),
        });
        syncPixelRatio();
        trackPointer();
      }
      const options = props?.data?.options || {};
      chart?.setOption(
        chartOptions(
          retheme && options.tooltip
            ? { ...options, tooltip: themedTooltip(options.tooltip) }
            : options,
        ),
        { lazyUpdate: true, notMerge: true },
      );
      syncCachedSeries(options);
      awaitPaint();
      chartInitialSetUp();
      windowResizeEventCallback();

      // we need that toolbox datazoom button initially selected
      chart?.dispatchAction({
        type: "takeGlobalCursor",
        key: "dataZoomSelect",
        dataZoomSelectActive: true,
      });
    };

    // Read from the model: getOption() deep-clones every series' data.
    const readReleasedState = (): ReleasedChartState => {
      const state: ReleasedChartState = { legend: [], dataZoom: [], visualMap: [] };
      const model = chart?.getModel();
      if (!model) return state;
      // A pie mirrors its legend clicks into the source options already.
      const isPie = model.getSeriesByIndex(0)?.subType === "pie";
      model.eachComponent("legend", (legend: any) => {
        state.legend.push(isPie ? undefined : legend.option?.selected);
      });
      model.eachComponent("dataZoom", (zoom: any, index: number) => {
        const range = ["slider", "inside"].includes(zoom.subType) && zoom.getPercentRange?.();
        if (range) state.dataZoom.push({ index, start: range[0], end: range[1] });
      });
      model.eachComponent("visualMap", (visualMap: any, index: number) => {
        const selected =
          visualMap.subType === "piecewise" ? visualMap.option?.selected : visualMap.option?.range;
        // An auto range follows the data extent, which the re-created chart computes itself.
        if (selected && !selected.auto) state.visualMap.push({ index, selected });
      });
      return state;
    };

    const restoreReleasedState = (state: ReleasedChartState) => {
      const model = chart?.getModel();
      const legendChanged = state.legend.some(
        (selected, index) =>
          selected &&
          !sameLegendSelection(selected, model?.getComponent("legend", index)?.option?.selected),
      );
      if (legendChanged) {
        chart?.setOption(
          { legend: state.legend.map((selected) => (selected ? { selected } : {})) },
          { lazyUpdate: true },
        );
      }
      // Silent, so a restored zoom is not reported as a new user zoom.
      state.dataZoom.forEach(({ index, start, end }) =>
        chart?.dispatchAction(
          { type: "dataZoom", dataZoomIndex: index, start, end },
          { silent: true },
        ),
      );
      state.visualMap.forEach(({ index, selected }) =>
        chart?.dispatchAction(
          { type: "selectDataRange", visualMapIndex: index, selected },
          { silent: true },
        ),
      );
    };

    // Print draws every panel, and a loading panel's overlay reads the live chart.
    const canRelease = () =>
      !!releasePanelId &&
      !store.state.printMode &&
      panelsLoadingState?.panels?.[releasePanelId] !== true;

    const releaseIfFar = () => {
      if (!farFromViewport || released || !chart || !canRelease()) return;
      releasedState = readReleasedState();
      optionsChangedWhileReleased = false;
      cleanupChart();
      released = true;
    };

    function recreateReleasedChart() {
      recreateQueue.delete(recreateReleasedChart);
      if (!released || !chartRef.value) return;
      try {
        createChart(true);
        // New options reset this state on a live chart too, so it is only put back over the same data.
        if (releasedState && !optionsChangedWhileReleased) restoreReleasedState(releasedState);
      } catch (e: any) {
        emit("error", {
          message: e,
          code: "",
        });
      }
      releasedState = null;
    }

    // A chart draws over several frames, so run them all now, with every animation jumped to its end.
    const drawAllFrames = () => {
      let finished = false;
      const onFinished = () => (finished = true);
      chart.on("finished", onFinished);
      const { animation, storage } = chart.getZr();
      const deadline = performance.now() + PRINT_DRAW_LIMIT_MS;
      while (!finished && performance.now() < deadline) {
        animation.update();
        storage.traverse((element: any) => element.stopAnimation(undefined, true));
      }
      chart.off("finished", onFinished);
    };

    // Chrome prints a canvas drawn during beforeprint as vector commands, whose clear wipes other panels.
    // Pixelated rendering is what makes it print the bitmap instead.
    const setPrintBitmap = (on: boolean) =>
      chartRef.value?.querySelectorAll("canvas").forEach((canvas: HTMLCanvasElement) => {
        canvas.style.imageRendering = on ? "pixelated" : "";
      });

    const drawForPrint = () => {
      // A kept-alive page that is not shown stays mounted outside the document.
      if (!released || !chartRef.value?.isConnected) return;
      recreateReleasedChart();
      if (!chart) return;
      drawAllFrames();
      setPrintBitmap(true);
      drawnForPrint = true;
    };

    const releaseAfterPrint = () => {
      if (!drawnForPrint) return;
      drawnForPrint = false;
      setPrintBitmap(false);
      releaseIfFar();
    };

    // Released beyond about two viewports, re-created within about one, so a scroll jitter never churns.
    const observeRelease = () => {
      const box: HTMLElement | null = chartRef.value;
      // ViewPanel and full screen render in a dialog, outside the grid, so they never release.
      releasePanelId = box?.closest(".grid-stack-item")?.getAttribute("gs-id") ?? null;
      if (!box || !releasePanelId) return;
      const root = scrollRootOf(box.closest(".grid-stack-item")!);
      releaseObserver = new IntersectionObserver(
        (entries) => {
          farFromViewport = !entries[entries.length - 1].isIntersecting;
          if (!farFromViewport) return;
          recreateQueue.delete(recreateReleasedChart);
          releaseIfFar();
        },
        { root, rootMargin: "200% 0% 200% 0%" },
      );
      recreateObserver = new IntersectionObserver(
        (entries) => {
          if (entries[entries.length - 1].isIntersecting && released) {
            queueRecreate(recreateReleasedChart, box);
          }
        },
        { root, rootMargin: "100% 0% 100% 0%" },
      );
      releaseObserver.observe(box);
      recreateObserver.observe(box);
      window.addEventListener("beforeprint", drawForPrint);
      window.addEventListener("afterprint", releaseAfterPrint);
    };

    // A panel far away when its load ends is released then.
    watch(
      () => {
        const panels = panelsLoadingState?.panels;
        return !!releasePanelId && panels?.[releasePanelId] === true;
      },
      (loading) => {
        if (!loading) releaseIfFar();
      },
    );

    watch(
      () => store.state.printMode,
      (printMode) => {
        if (printMode) recreateReleasedChart();
      },
    );

    //need to resize chart on activated
    onActivated(async () => {
      try {
        await nextTick();
        await nextTick();
        await nextTick();
        await nextTick();
        await nextTick();
        await nextTick();
        await nextTick();
        if (unmounted) return;
        createChart();
      } catch (e: any) {
        emit("error", {
          message: e,
          code: "",
        });
      }
    });

    // Clean up on deactivate
    onDeactivated(() => {
      cleanupChart();
    });

    watch(
      () => props.findLineOnContextMenu,
      (on) => {
        try {
          // Merge only the switch, so zoom and other interactive state survive the flip.
          chart?.setOption(lineStrokeEventsPatch(chart.getOption()?.series, on), {
            lazyUpdate: true,
          });
        } catch (error) {
          console.error("Error during setOption", error);
        }
      },
    );

    watch(
      () => props.height,
      async () => {
        try {
          await nextTick();
          chart?.resize();
          applySvgPrintViewBox();
        } catch (e) {
          console.error("Error while resizing", e);
        }
      },
    );

    watch(
      () => props.data.options,
      async () => {
        try {
          await nextTick();
          // A released chart draws the latest options when it is re-created.
          if (released) {
            optionsChangedWhileReleased = true;
            return;
          }
          resizeToBox();
          try {
            const options = props?.data?.options || {};
            const drawable = chartOptions(options);
            const next = recordDrawn(options, drawable, props?.data?.inputs);
            // An object changed in place keeps its identity, so only a new object may skip the full draw.
            if (
              chart &&
              next &&
              drawn &&
              options !== drawn.source &&
              next.inputs === drawn.inputs &&
              next.settings === drawn.settings &&
              sameSeriesData(next.options.series, drawn.options.series)
            ) {
              // A refresh redraws unchanged points to move its fresh-data shading, which is the graphic.
              if (next.graphic !== drawn.graphic) {
                chart.setOption(
                  { graphic: next.options.graphic ?? [] },
                  { lazyUpdate: true, replaceMerge: ["graphic"] },
                );
                graphicMerged = true;
              }
            } else {
              chart?.setOption(drawable, {
                lazyUpdate: true,
                notMerge: true,
              });
              graphicMerged = false;
            }
            drawn = chart ? next : null;
            syncCachedSeries(options);
            awaitPaint();
          } catch (error) {
            console.error("Error during setOption", error);
          }

          // we need that toolbox datazoom button initially selected
          // for that we required to dispatch an event
          // while dispatching an event we need to pass a datazoomselectactive as true
          // this action is available in the echarts docs in list of brush actions
          chart?.dispatchAction({
            type: "takeGlobalCursor",
            key: "dataZoomSelect",
            dataZoomSelectActive: true,
          });
          windowResizeEventCallback();
        } catch (e: any) {
          emit("error", {
            message: e,
            code: "",
          });
        }
      },
    );
    return {
      chartRef,
      chartId,
      fractionalPixelRatio,
      hoveredSeriesState,
      handleNativeContextMenu,
      onChartMouseLeave,
      get chart() {
        return chart;
      },
    };
  },
});
</script>

<style scoped>
/* keep(lib-override:echarts): print-only overrides for ECharts' inline pixel
   dimensions, which it writes onto its own DOM, so charts scale to their container when
   GridStack shrinks panels to fit the printed page. Targets ECharts-generated
   DOM (wrapper div / canvas / svg) that utilities can't reach. */
@media print {
  /* Clip the ECharts wrapper to prevent chart overflow but don't scale */
  .chart-container > :deep(div[style*="position: relative"]) {
    overflow: hidden !important;
    max-width: 100% !important;
    max-height: 100% !important;
  }

  /* Prevent canvas from exceeding container size without scaling */
  .chart-container :deep(canvas),
  .chart-container :deep(svg) {
    max-width: 100% !important;
    max-height: 100% !important;
    object-fit: contain !important;
  }
}
</style>
