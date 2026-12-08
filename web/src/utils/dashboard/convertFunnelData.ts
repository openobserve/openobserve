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

import { chartColor } from "@/utils/chartTheme";
import { escapeHtml } from "@/utils/html";
import { getDataValue } from "./aliasUtils";
import { formatUnitValue, getUnitValue } from "./convertDataIntoUnitValue";
import { groupName, isStandIn, paintByPalette } from "./categoryNodes";
import { drawnQueryIndex, undrawnQueryCount } from "./chartTypeGroups";
import { labelColorOn } from "./chartLabelContrast";
import { calculateWidthText } from "./chartDimensionUtils";
import { splitGraphemes } from "@/lib/core/Typography/middleTruncate";

export const FUNNEL_SORTS = ["descending", "ascending", "none"] as const;
export const FUNNEL_ORIENTS = ["vertical", "horizontal"] as const;
export const DEFAULT_FUNNEL_SORT = "descending";
export const DEFAULT_FUNNEL_ORIENT = "vertical";
/** zrender cuts a label's text to one pixel less than the label's width. */
export const ZRENDER_TRUNCATE_PX = 1;
const FUNNEL_CONFIG_KEYS = ["funnel_sort", "funnel_orient", "funnel_show_percent"] as const;
const LABEL_LINE_HEIGHT = 16;
const LABEL_LINE_LENGTH = 20;
const LABEL_PADDING = 8;
const INSIDE_LABEL_PADDING = 12;
const LABEL_EDGE_GAP = 4;
// Below half the plot, stage widths are squeezed until the funnel stops reading as one.
const LABEL_COLUMN_MAX_SHARE = 0.5;
// A label above or below a horizontal funnel may spill into its neighbours' room down to this width;
// ECharts hides whichever labels then overlap.
const MIN_OUTSIDE_LABEL_WIDTH = 21;
const PLOT_TOP = 16;
const PLOT_BOTTOM = 16;
const PLOT_SIDE_SHARE = 0.04;
const STAGE_GAP = 2;
const STAGE_BORDER = 1;
// ECharts draws no stage narrower than this share of the funnel's width (its `minSize`).
const STAGE_MIN_SHARE = 0.02;
// Below this height no stage of a horizontal funnel holds its two-line label inside.
const MIN_PLOT_HEIGHT = 2 * LABEL_LINE_HEIGHT + LABEL_EDGE_GAP;
const FALLBACK_PANEL = { width: 800, height: 400 };

/** One funnel stage; `percent` is its share of the largest stage. */
export interface FunnelStage {
  name: string;
  /** The stage's own x value when the shown name stands in for a missing (null) or empty one. */
  rawName?: string | null;
  value: number;
  percent: number;
  itemStyle?: { color: string };
  label?: Record<string, any>;
  labelLine?: { show: boolean };
  labelInside?: boolean;
}

/** What the funnel left out: rows whose value is missing, not a number or negative, and visible queries after the first. */
export interface FunnelNotice {
  skippedRows: number;
  ignoredQueries: number;
}

const toNumber = (value: unknown): number | null => {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") {
    return null;
  }
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
};

const choice = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
  allowed.includes(value as T) ? (value as T) : fallback;

/** Funnel settings mean nothing to another type, and would ride along in its saved panel and exports. */
export const dropFunnelConfig = (panel: { type?: string; config?: Record<string, unknown> }) => {
  if (!panel?.config || panel.type === "funnel") return;
  for (const key of FUNNEL_CONFIG_KEYS) delete panel.config[key];
};

/** Sums the y field per x value of the first visible query, in query order, counting the rows left out; percents are of the largest stage. */
export const buildFunnelStages = (
  panelSchema: any,
  data: any[],
): { stages: FunnelStage[]; skippedRows: number } => {
  // Each stage is one measure, so a saved panel with more queries draws only its first visible one.
  const queries: any[] = panelSchema?.queries ?? [];
  const drawn = drawnQueryIndex(queries);
  const rows = data?.[drawn];
  const stage = queries[drawn]?.fields?.x?.[0];
  const value = queries[drawn]?.fields?.y?.[0];
  if (!Array.isArray(rows) || !stage || !value) return { stages: [], skippedRows: 0 };
  const byKey = new Map<string | null, FunnelStage>();
  let skippedRows = 0;
  rows.forEach((row: any) => {
    const amount = toNumber(getDataValue(row, value.alias));
    if (amount === null || amount < 0) {
      skippedRows++;
      return;
    }
    const raw = getDataValue(row, stage.alias);
    const key = raw === null || raw === undefined ? null : String(raw);
    const found = byKey.get(key);
    if (found) found.value += amount;
    else {
      const rawName = isStandIn(key) ? { rawName: key } : {};
      byKey.set(key, { name: groupName(key), ...rawName, value: amount, percent: 0 });
    }
  });
  const stages = [...byKey.values()];
  // In query order the first row can be any stage, and a percent above 100 reads as an error.
  const base = Math.max(...stages.map((item) => item.value), 0);
  stages.forEach((item) => {
    item.percent = base > 0 ? (item.value / base) * 100 : 0;
  });
  return { stages, skippedRows };
};

// Bold, as ECharts draws a hovered label, so a text that fits at rest still fits under the pointer.
const labelWidth = (text: string) =>
  Math.max(...text.split("\n").map((line) => calculateWidthText(line, undefined, "bold")));

const fitsWidth = (text: string, width: number) => labelWidth(text) <= width - ZRENDER_TRUNCATE_PX;

/** The label cut to a width: whole, else the longest start of the name with "…", else the value alone. */
const fitLabel = (name: string, separator: string, value: string, width: number) => {
  const whole = `${name}${separator}${value}`;
  if (fitsWidth(whole, width)) return whole;
  // Whole graphemes, so a cut never leaves half a flag, a joined emoji or an accent without its letter.
  const graphemes = splitGraphemes(name);
  const cut = (count: number) => `${graphemes.slice(0, count).join("")}…${separator}${value}`;
  let fit = 0;
  for (let over = graphemes.length; over - fit > 1;) {
    const mid = Math.floor((fit + over) / 2);
    if (fitsWidth(cut(mid), width)) fit = mid;
    else over = mid;
  }
  // A lone "…" tells nothing about the stage and takes room from the value; the tooltip has the name.
  return fit > 0 ? cut(fit) : value;
};

/** Inside when the whole text fits there; else beside the stage, unless neither side holds the whole
 * text and the inside is wider. `width` is what the text is cut to; none means it is drawn whole. */
const chooseSide = (
  text: { inside: string; outside: string },
  room: { tall: boolean; inside: number; outside: number },
): { inside: boolean; width?: number } => {
  if (room.tall && labelWidth(text.inside) <= room.inside) return { inside: true };
  if (fitsWidth(text.outside, room.outside) || !room.tall || room.inside <= room.outside) {
    return { inside: false, width: room.outside };
  }
  return { inside: true, width: room.inside };
};

const sortedForDisplay = (stages: FunnelStage[], sort: string) =>
  sort === "none"
    ? [...stages]
    : [...stages].sort((a, b) => (sort === "ascending" ? a.value - b.value : b.value - a.value));

const hideLabel = (stage: FunnelStage) => {
  stage.label = { show: false };
  stage.labelLine = { show: false };
};

/** For a stacking funnel, whose stages are all too thin for an inside label: the largest stages, one per
 * label line, keep a label, and the funnel leaves them a column on its right. */
const stackedLabels = (
  stages: FunnelStage[],
  plot: { panelHeight: number; left: number; width: number },
  text: (stage: FunnelStage) => string,
) => {
  // ECharts squeezes stacked labels back over each other once they pass the panel's height.
  const kept = [...stages]
    .sort((a, b) => b.value - a.value)
    .slice(0, Math.floor(plot.panelHeight / LABEL_LINE_HEIGHT));
  // The label beside the widest stage must fit the widest kept text; the funnel keeps its left edge.
  const widest = Math.max(0, ...kept.map((stage) => labelWidth(text(stage)) + ZRENDER_TRUNCATE_PX));
  const column = Math.min(
    Math.max(widest + LABEL_LINE_LENGTH + LABEL_PADDING - plot.left, 0),
    plot.width * LABEL_COLUMN_MAX_SHARE,
  );
  return { kept, column };
};

/** Labels each stage inside or beside it (`chooseSide`), with no label where its value cannot fit.
 * A crowded vertical funnel keeps its largest stages' labels, stacked in a column it narrows to leave. */
export const placeFunnelLabels = (
  stages: FunnelStage[],
  options: {
    horizontal: boolean;
    sort: string;
    panel: { width: number; height: number };
    text: (stage: FunnelStage) => { inside: string; outside: string; value: string };
  },
): {
  top: number;
  bottom: number;
  widthShare: number;
  gap: number;
  borderWidth: number;
  stack: boolean;
} => {
  const { horizontal, panel } = options;
  const ordered = sortedForDisplay(stages, options.sort);
  const max = Math.max(...stages.map((stage) => stage.value), 0);
  const plotWidth = panel.width * (1 - 2 * PLOT_SIDE_SHARE);
  const plotLeft = panel.width * PLOT_SIDE_SHARE;
  // Distance from a stage edge to the far side of a label above or below it.
  const outsideReach = LABEL_LINE_LENGTH + 5 + LABEL_LINE_HEIGHT / 2 + 2;
  const inset = { top: PLOT_TOP, bottom: PLOT_BOTTOM };
  // Gap and border repeat per stage, so a crowded funnel shrinks them to at most half a stage's pitch.
  // Only a horizontal funnel re-insets, and across its flow, so this axis holds for both passes.
  const along = horizontal ? plotWidth : Math.max(panel.height - inset.top - inset.bottom, 1);
  const share = Math.min(1, along / ordered.length / (2 * (STAGE_GAP + STAGE_BORDER)));
  const gap = STAGE_GAP * share;
  const borderWidth = STAGE_BORDER * share;
  // Beside stages thinner than a line, a vertical funnel's outside labels cover each other; a horizontal
  // funnel's alternate above and below, where a vertical shift would push them together.
  const stack = !horizontal && along / ordered.length < LABEL_LINE_HEIGHT;
  const { kept, column } = stack
    ? stackedLabels(
        stages,
        { panelHeight: panel.height, left: plotLeft, width: plotWidth },
        (stage) => options.text(stage).outside,
      )
    : { kept: [], column: 0 };

  const place = (within?: { top: number; bottom: number }) => {
    const plotHeight = Math.max(panel.height - inset.top - inset.bottom, 1);
    // The size axis runs across the flow; each stage gets an equal slot along it.
    const across = horizontal ? plotHeight : plotWidth - column;
    const slot = (along - gap * (ordered.length - 1)) / ordered.length;
    const need = { top: 0, bottom: 0 };
    ordered.forEach((stage, index) => {
      // ECharts draws an ascending funnel from its far end, so each stage narrows to the next smaller one.
      const next =
        (options.sort === "ascending" ? ordered[index - 1] : ordered[index + 1])?.value ?? 0;
      const scale = (value: number) =>
        across * (STAGE_MIN_SHARE + (1 - STAGE_MIN_SHARE) * (max > 0 ? value / max : 0));
      const thickness = scale((stage.value + next) / 2);
      const text = options.text(stage);
      const lines = text.inside.split("\n").length;
      // The label spans part of the stage along the flow, so it must fit where the stage is thinnest under it.
      const labelAlong = horizontal ? labelWidth(text.inside) : lines * LABEL_LINE_HEIGHT;
      const reach = Math.max(0, 0.5 - labelAlong / 2 / Math.max(slot, 1));
      const narrow = scale(Math.min(stage.value, next));
      const thinnest = narrow + (scale(Math.max(stage.value, next)) - narrow) * reach;
      // Shortening a name never lowers its label, so the label's lines must fit inside as they are.
      const tallEnough = horizontal
        ? thinnest >= lines * LABEL_LINE_HEIGHT + LABEL_EDGE_GAP
        : slot >= LABEL_LINE_HEIGHT;
      const insideRoom = horizontal ? slot - LABEL_PADDING : thinnest - INSIDE_LABEL_PADDING;
      // Alternating sides keeps neighbouring outside labels of a horizontal funnel apart.
      const side = index % 2 ? "bottom" : "top";
      // A horizontal label is centred over its stage, which an ascending funnel lays out from the right.
      const offset = index * (slot + gap) + slot / 2;
      const centre =
        options.sort === "ascending" ? plotLeft + plotWidth - offset : plotLeft + offset;
      const room = horizontal
        ? Math.min(
            Math.max(2 * slot - LABEL_PADDING, MIN_OUTSIDE_LABEL_WIDTH),
            2 * Math.min(centre, panel.width - centre) - LABEL_EDGE_GAP,
          )
        : plotLeft + column + (across - thickness) / 2 - LABEL_LINE_LENGTH - LABEL_PADDING;
      const placed = chooseSide(text, { tall: tallEnough, inside: insideRoom, outside: room });
      stage.labelInside = placed.inside;
      // A number cut short reads as another number, so a stage with no room for its value has no label.
      if (placed.width !== undefined && !fitsWidth(text.value, placed.width)) {
        hideLabel(stage);
        return;
      }
      if (placed.inside) {
        stage.label = {
          position: "inside",
          color: labelColorOn(stage.itemStyle?.color),
          ...(placed.width === undefined ? {} : { width: placed.width }),
        };
        stage.labelLine = { show: false };
        return;
      }
      if (horizontal) {
        const spill = outsideReach - (across - scale(stage.value)) / 2;
        if (spill > (within?.[side] ?? Infinity)) {
          hideLabel(stage);
          return;
        }
        need[side] = Math.max(need[side], spill);
      }
      stage.label = {
        position: horizontal ? side : "right",
        color: chartColor("--color-text-body"),
        width: placed.width,
      };
      stage.labelLine = { show: true };
    });
    return need;
  };

  // Make room for labels above or below thick stages. A smaller plot can move more labels outside, so
  // place again until the room holds them all; the room only grows, and a label never needs more than its reach.
  let need = place();
  while (need.top > inset.top - PLOT_TOP || need.bottom > inset.bottom - PLOT_BOTTOM) {
    const top = PLOT_TOP + Math.ceil(Math.max(need.top, inset.top - PLOT_TOP));
    const bottom = PLOT_BOTTOM + Math.ceil(Math.max(need.bottom, inset.bottom - PLOT_BOTTOM));
    if (panel.height - top - bottom < MIN_PLOT_HEIGHT) {
      // Room for every label would leave the funnel too thin, so it keeps the whole plot instead and a
      // label above or below it shows only where it stays on the panel.
      inset.top = PLOT_TOP;
      inset.bottom = PLOT_BOTTOM;
      place(inset);
      break;
    }
    inset.top = top;
    inset.bottom = bottom;
    need = place();
  }
  if (stack) {
    stages
      .filter((stage) => stage.labelInside === false && !kept.includes(stage))
      .forEach(hideLabel);
    // The labels go to the largest stages, so after one with no room for its value the smaller ones go too.
    const firstHidden = kept.findIndex((stage) => stage.label?.show === false);
    if (firstHidden >= 0) kept.slice(firstHidden).forEach(hideLabel);
  }
  // A label column left with no label in it would only squeeze the funnel.
  const labelled = kept.some((stage) => stage.label?.show !== false);
  const widthShare = 1 - 2 * PLOT_SIDE_SHARE - (labelled ? column : 0) / panel.width;
  return { ...inset, widthShare, gap, borderWidth, stack };
};

const formatPercent = (percent: number) => `${Math.round(percent * 10) / 10}%`;

/** Converts SQL rows into a funnel: one stage per x value, sized by the y value. */
export const convertFunnelData = (panelSchema: any, data: any, store: any, chartPanelRef?: any) => {
  const config = panelSchema?.config ?? {};
  const { stages, skippedRows } = buildFunnelStages(panelSchema, Array.isArray(data) ? data : []);
  const funnelNotice: FunnelNotice = {
    skippedRows,
    ignoredQueries: undrawnQueryCount(panelSchema?.queries),
  };
  const extras = { panelId: panelSchema?.id, funnelNotice };
  if (!stages.length) return { options: { series: [] }, extras };

  paintByPalette(stages, config, store?.state?.theme);
  const format = (value: unknown) =>
    formatUnitValue(getUnitValue(value, config.unit, config.unit_custom, config.decimals));
  const showPercent = config.funnel_show_percent === true;
  const describe = (stage: FunnelStage | undefined, value: unknown) =>
    showPercent && stage ? `${format(value)} (${formatPercent(stage.percent)})` : format(value);
  const horizontal =
    choice(config.funnel_orient, FUNNEL_ORIENTS, DEFAULT_FUNNEL_ORIENT) === "horizontal";
  const sort = choice(config.funnel_sort, FUNNEL_SORTS, DEFAULT_FUNNEL_SORT);
  // Placement measures the same text the formatter draws, so both build it from these separators.
  const outsideSeparator = "  ";
  const insideSeparator = horizontal ? "\n" : outsideSeparator;
  const labelText = (stage: FunnelStage) => {
    const value = describe(stage, stage.value);
    return {
      inside: `${stage.name}${insideSeparator}${value}`,
      outside: `${stage.name}${outsideSeparator}${value}`,
      value,
    };
  };
  const { top, bottom, widthShare, gap, borderWidth, stack } = placeFunnelLabels(stages, {
    horizontal,
    sort,
    panel: {
      width: chartPanelRef?.value?.offsetWidth || FALLBACK_PANEL.width,
      height: chartPanelRef?.value?.offsetHeight || FALLBACK_PANEL.height,
    },
    text: labelText,
  });

  const options = {
    backgroundColor: "transparent",
    tooltip: {
      show: true,
      trigger: "item",
      appendToBody: true,
      className: "o2-echarts-tooltip",
      textStyle: { color: chartColor("--color-tooltip-text"), fontSize: 12 },
      backgroundColor: chartColor("--color-tooltip-bg"),
      borderColor: chartColor("--color-tooltip-border"),
      formatter: (params: any) =>
        `${escapeHtml(params?.name ?? "")}: <strong>${escapeHtml(describe(params?.data, params?.value))}</strong>`,
    },
    series: [
      {
        type: "funnel",
        sort,
        orient: horizontal ? "horizontal" : "vertical",
        top,
        bottom,
        left: `${PLOT_SIDE_SHARE * 100}%`,
        width: `${widthShare * 100}%`,
        minSize: `${STAGE_MIN_SHARE * 100}%`,
        // With every stage at 0 ECharts' value range collapses and it draws each stage half wide.
        max: Math.max(...stages.map((stage) => stage.value)) || 1,
        gap,
        itemStyle: { borderColor: chartColor("--color-surface-base"), borderWidth },
        label: {
          show: true,
          position: "inside",
          lineHeight: LABEL_LINE_HEIGHT,
          textBorderWidth: 0,
          overflow: "truncate",
          // Only the name gives way to a narrow width, since the truncate here would cut the value off the end.
          formatter: (params: any) => {
            const stage = params?.data ?? { name: params?.name, value: params?.value };
            const separator = stage.labelInside === false ? outsideSeparator : insideSeparator;
            const value = describe(stage, stage.value);
            return fitLabel(String(stage.name), separator, value, stage.label?.width ?? Infinity);
          },
        },
        labelLine: {
          length: LABEL_LINE_LENGTH,
          lineStyle: { color: chartColor("--color-border-default") },
        },
        // Pinning y at the label's own place, its stage's middle, makes ECharts redraw its leader line after
        // the shift; the label's rect would carry the previous pin into every redraw that reuses the label.
        labelLayout: (params: { dataIndex: number; rect: { y: number; height: number } }) =>
          stack && stages[params.dataIndex]?.labelInside === false
            ? {
                hideOverlap: true,
                moveOverlap: "shiftY",
                y: params.rect.y + params.rect.height / 2,
              }
            : { hideOverlap: true },
        emphasis: { label: { fontWeight: "bold" } },
        data: stages,
      },
    ],
  };
  return { options, extras };
};
