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

import { computed, ref, type ComputedRef, type Ref } from "vue";
import { isEqual } from "lodash-es";
import { calculateWidthText } from "@/utils/dashboard/chartDimensionUtils";
import {
  buildLegendTableRows,
  legendTableKeys,
  type LegendTableRow,
} from "@/utils/dashboard/legendTable";

// A table wider than this share of the panel leaves the plot unreadable, so it goes under the chart.
const MAX_SIDE_SHARE = 0.55;
const NAME_CHROME = 56;
const VALUE_CHROME = 28;
const VALUE_MIN_WIDTH = 76;
const NAME_MAX_WIDTH = 260;
const NAME_MIN_WIDTH = 140;
const NAME_FLOOR = 96;
const MAX_BOX_PERCENT = 80;

interface PanelLegendTableInput {
  panelSchema: ComputedRef<any> | Ref<any>;
  panelData: Ref<any>;
  hasData: () => boolean;
  chart: () => any;
  hoveredSeriesState: any;
}

const sizeOf = (size: { value?: unknown; unit?: string } | null | undefined) => {
  const value = parseFloat(String(size?.value ?? ""));
  return Number.isFinite(value) && value > 0 ? `${value}${size?.unit === "%" ? "%" : "px"}` : null;
};

const toPixels = (size: string, whole: number) =>
  size.endsWith("%") ? (whole * parseFloat(size)) / 100 : parseFloat(size);

// Text length decides which string is measured, so a long legend costs one canvas measurement.
const widest = (texts: string[]): number =>
  calculateWidthText(texts.reduce((a, b) => (b.length > a.length ? b : a), ""));

/** The sortable legend a panel shows when it lists values per series, and its link to the chart. */
export const usePanelLegendTable = (input: PanelLegendTableInput) => {
  const panelWidth = ref(0);
  const hiddenNames = ref<ReadonlySet<string>>(new Set());
  const paintedColors = ref<Record<string, string>>({});

  const valueKeys = computed(() => legendTableKeys(input.panelSchema.value));
  const builtRows = computed<LegendTableRow[]>(() =>
    valueKeys.value.length && input.hasData()
      ? buildLegendTableRows(input.panelData.value?.options, input.panelSchema.value)
      : [],
  );
  const rows = computed(() =>
    builtRows.value.map((row) =>
      row.color ? row : { ...row, color: paintedColors.value[row.name] },
    ),
  );
  const visible = computed(() => builtRows.value.length > 0);
  const valueWidth = computed(() =>
    Math.max(
      VALUE_MIN_WIDTH,
      widest(builtRows.value.flatMap((row) => valueKeys.value.map((key) => row.text[key]))) +
        VALUE_CHROME,
    ),
  );
  const nameWidth = computed(
    () => Math.min(widest(builtRows.value.map((row) => row.label)), NAME_MAX_WIDTH) + NAME_CHROME,
  );
  const sideWidth = computed(() => nameWidth.value + valueWidth.value * valueKeys.value.length);
  const beside = computed(() => {
    const config = input.panelSchema.value?.config;
    if (config?.legends_position !== "right") return false;
    return (
      !!sizeOf(config.legend_width) ||
      panelWidth.value === 0 ||
      sideWidth.value <= panelWidth.value * MAX_SIDE_SHARE
    );
  });
  const boxWidth = computed(() => {
    if (!beside.value) return panelWidth.value;
    const chosen = sizeOf(input.panelSchema.value?.config?.legend_width);
    if (!chosen) return sideWidth.value;
    const most = (panelWidth.value * MAX_BOX_PERCENT) / 100;
    return Math.min(toPixels(chosen, panelWidth.value), most);
  });
  const nameMinWidth = computed(() => {
    const wanted = Math.min(nameWidth.value, NAME_MIN_WIDTH);
    if (!panelWidth.value) return wanted;
    return Math.min(wanted, Math.max(boxWidth.value - valueWidth.value, NAME_FLOOR));
  });
  // Pinned names stay on top while the values scroll, so without room for one value they hide them all.
  const pinNames = computed(
    () => !panelWidth.value || nameMinWidth.value + valueWidth.value <= boxWidth.value,
  );
  const boxStyle = computed(() => {
    const config = input.panelSchema.value?.config;
    if (beside.value) {
      return {
        width: sizeOf(config?.legend_width) ?? `${sideWidth.value}px`,
        maxWidth: `${MAX_BOX_PERCENT}%`,
      };
    }
    const height = sizeOf(config?.legend_height);
    return height ? { height, maxHeight: `${MAX_BOX_PERCENT}%` } : {};
  });
  const activeName = computed(() => input.hoveredSeriesState?.value?.hoveredSeriesName || null);

  // The classic palette leaves the colours to the chart, so they are known only once it has painted.
  const readPaintedColors = () => {
    const colors: Record<string, string> = {};
    for (const { name, color } of builtRows.value) {
      if (color) continue;
      try {
        const painted = input.chart()?.getVisual?.({ seriesName: name }, "color");
        if (typeof painted === "string") colors[name] = painted;
      } catch {
        // ECharts throws for a series it has not drawn yet; the next finished draw reads it.
      }
    }
    if (!isEqual(colors, paintedColors.value)) paintedColors.value = colors;
  };

  // A redraw can reset the chart's own selection, so the dimmed rows are always read back from it.
  const syncHidden = () => {
    const selected = input.chart()?.getModel?.()?.getComponent("legend")?.option?.selected ?? {};
    const names = Object.keys(selected).filter((name) => selected[name] === false);
    const current = hiddenNames.value;
    if (names.length === current.size && names.every((name) => current.has(name))) return;
    hiddenNames.value = new Set(names);
  };

  const syncWithChart = () => {
    if (!visible.value) return;
    readPaintedColors();
    syncHidden();
  };

  const toggle = (name: string) => {
    input.chart()?.dispatchAction({ type: "legendToggleSelect", name });
    syncHidden();
  };

  let highlighted: string | null = null;
  const hover = (name: string | null) => {
    const chart = input.chart();
    if (highlighted !== null) chart?.dispatchAction({ type: "downplay", seriesName: highlighted });
    // Highlighting a hidden series would fade every series that is still drawn.
    highlighted = name !== null && hiddenNames.value.has(name) ? null : name;
    if (highlighted !== null) chart?.dispatchAction({ type: "highlight", seriesName: highlighted });
  };

  return {
    panelWidth,
    valueKeys,
    valueWidth,
    nameMinWidth,
    pinNames,
    rows,
    visible,
    beside,
    boxStyle,
    activeName,
    hiddenNames,
    syncWithChart,
    toggle,
    hover,
  };
};
