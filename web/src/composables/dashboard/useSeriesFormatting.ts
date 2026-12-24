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

import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch, type Ref } from "vue";
import { useStore } from "vuex";
import { isRowTimeline } from "@/utils/dashboard/chartTypeGroups";
import { clampDecimals, MAX_DECIMALS } from "@/utils/dashboard/convertDataIntoUnitValue";
import {
  valueMappingPatternError,
  type ValueMappingPatternError,
} from "@/utils/dashboard/tableConfigUtils";
import {
  seriesStyleConfigItems,
  seriesStyleKeyOf,
  type SeriesDrawStyle,
  type SeriesLineStyle,
  type SeriesTransform,
  type SeriesYAxisSide,
} from "@/utils/dashboard/seriesOverrides";
import { SERIES_STYLE_CHART_TYPES } from "@/utils/dashboard/seriesStyleOverrides";

/** How the dialog matches a series: an exact legend name or a pattern. */
export type SeriesDraftMatch = "name" | "regex";

/** Thresholds as an override stores them; same shape as `config.thresholds`. */
export interface SeriesOverrideThresholds {
  mode?: "absolute" | "percentage";
  showAs?: "color_line" | "color" | "line" | "color_band" | "dashed_line";
  baseColor?: string | null;
  steps?: { value: number; color: string }[];
}

/** A chart entry of `config.override_config`; table entries use matchBy "name". */
export interface SeriesOverrideEntry {
  field: { matchBy: "series" | "series_regex"; value: string };
  config: { type: string; value: unknown }[];
}

/** Style settings while the dialog edits them; "", null and false mean the panel default. */
export interface SeriesStyleDraft {
  lineStyle: SeriesLineStyle | null;
  lineWidth: string;
  fillOpacity: string;
  showPoints: boolean | null;
  drawStyle: SeriesDrawStyle | null;
  stackGroup: string;
  yAxis: SeriesYAxisSide | null;
  hideFrom: { chart: boolean; legend: boolean; tooltip: boolean };
  transform: SeriesTransform | null;
}

/** One override while the Series Formatting dialog edits it; "" and null mean inherit. */
export interface SeriesOverrideDraft {
  id: number;
  matchBy: SeriesDraftMatch;
  value: string;
  displayName: string;
  unit: string | null;
  unitCustom: string;
  decimals: string;
  color: string | null;
  thresholds: SeriesOverrideThresholds | undefined;
  /** Per-series value mappings; only the state timeline reads them. */
  valueMappings?: any[];
  style: SeriesStyleDraft;
}

/** The applied panel schema plus the data the editor already fetched for it. */
export interface SeriesOverridePreviewSource {
  panelSchema: any;
  data: any;
  metadata?: any;
  resultMetaData?: any;
  /** Query indexes the editor hides from the panel. */
  hiddenQueries?: number[];
  /** The panel is still fetching, so its data is not a result yet. */
  loading?: boolean;
  /** The panel's last run failed, so its data is not a result. */
  failed?: boolean;
}

const PREVIEW_DEBOUNCE_MS = 120;
// Converters lay a panel out by its size, and gauges cannot lay out a detached element's 0 x 0.
const NAME_PROBE_SIZE = { width: 800, height: 400 };
const STORED_MATCH = { name: "series", regex: "series_regex" } as const;
const BAR_CHART_TYPES: ReadonlySet<string> = new Set(["bar", "h-bar", "stacked", "h-stacked"]);
const MAX_FILL_OPACITY = 100;

export const MAX_SERIES_LINE_WIDTH = 20;

let nextDraftId = 0;

export const emptySeriesStyleDraft = (): SeriesStyleDraft => ({
  lineStyle: null,
  lineWidth: "",
  fillOpacity: "",
  showPoints: null,
  drawStyle: null,
  stackGroup: "",
  yAxis: null,
  hideFrom: { chart: false, legend: false, tooltip: false },
  transform: null,
});

const numberText = (value: unknown): string =>
  typeof value === "number" && Number.isFinite(value) ? String(value) : "";

const readStyleItem = (style: SeriesStyleDraft, type: string, value: any) => {
  const key = seriesStyleKeyOf(type);
  if (key === "lineWidth" || key === "fillOpacity") style[key] = numberText(value);
  else if (key === "showPoints") style.showPoints = typeof value === "boolean" ? value : null;
  else if (key === "stackGroup") style.stackGroup = typeof value === "string" ? value : "";
  else if (key === "hideFrom") {
    style.hideFrom = {
      chart: value?.chart === true,
      legend: value?.legend === true,
      tooltip: value?.tooltip === true,
    };
  } else if (key) (style as any)[key] = typeof value === "string" ? value : null;
};

const cloneThresholds = (thresholds: unknown): SeriesOverrideThresholds | undefined => {
  const steps = (thresholds as SeriesOverrideThresholds | undefined)?.steps;
  return Array.isArray(steps) && steps.length > 0
    ? JSON.parse(JSON.stringify(thresholds))
    : undefined;
};

/** True for the chart entries of `override_config`; every other entry belongs to tables. */
export const isSeriesOverrideEntry = (entry: any): entry is SeriesOverrideEntry =>
  entry?.field?.matchBy === "series" || entry?.field?.matchBy === "series_regex";

/** The chart entries of a panel's `override_config`, in order. */
export const getSeriesOverrideEntries = (overrideConfig: unknown): SeriesOverrideEntry[] =>
  Array.isArray(overrideConfig) ? overrideConfig.filter(isSeriesOverrideEntry) : [];

/** Replaces the chart entries and keeps every table entry in its order; chart entries follow, in override order. */
export const withSeriesOverrideEntries = (
  overrideConfig: unknown,
  entries: SeriesOverrideEntry[],
): any[] => [
  ...(Array.isArray(overrideConfig) ? overrideConfig : []).filter(
    (entry) => !isSeriesOverrideEntry(entry),
  ),
  ...entries,
];

export const emptySeriesOverrideDraft = (
  matchBy: SeriesDraftMatch,
  value = "",
): SeriesOverrideDraft => ({
  id: ++nextDraftId,
  matchBy,
  value,
  displayName: "",
  unit: null,
  unitCustom: "",
  decimals: "",
  color: null,
  thresholds: undefined,
  style: emptySeriesStyleDraft(),
});

/** A stored series entry as an editable draft (a copy, so Cancel discards edits). */
export const toSeriesOverrideDraft = (stored: any): SeriesOverrideDraft => {
  const draft = emptySeriesOverrideDraft(
    stored?.field?.matchBy === "series_regex" ? "regex" : "name",
    typeof stored?.field?.value === "string" ? stored.field.value : "",
  );
  for (const item of Array.isArray(stored?.config) ? stored.config : []) {
    const value = item?.value;
    if (item?.type === "unit") {
      draft.unit = typeof value?.unit === "string" && value.unit !== "" ? value.unit : null;
      draft.unitCustom = typeof value?.customUnit === "string" ? value.customUnit : "";
    } else if (item?.type === "decimals") {
      draft.decimals = value === null || value === undefined ? "" : String(value);
    } else if (item?.type === "display_name") {
      draft.displayName = typeof value === "string" ? value : "";
    } else if (item?.type === "series_color") {
      draft.color = typeof value === "string" && value !== "" ? value : null;
    } else if (item?.type === "thresholds") {
      draft.thresholds = cloneThresholds(value);
    } else if (item?.type === "value_mappings" && Array.isArray(value)) {
      draft.valueMappings = JSON.parse(JSON.stringify(value));
    } else if (seriesStyleKeyOf(item?.type)) {
      readStyleItem(draft.style, item.type, value);
    }
  }
  return draft;
};

/** A whole number of decimals up to 100, or null when the field is empty or not a number >= 0. */
export const parseDecimals = (text: string | number | null | undefined): number | null => {
  if (text === null || text === undefined || String(text).trim() === "") return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) && parsed >= 0 ? clampDecimals(parsed) : null;
};

/** True when a typed Decimals value lies outside 0–100; Save refuses it rather than clamping it. */
export const isDecimalsOutOfRange = (text: string | number | null | undefined): boolean => {
  if (text === null || text === undefined || String(text).trim() === "") return false;
  const parsed = Number(text);
  return !Number.isFinite(parsed) || parsed < 0 || parsed > MAX_DECIMALS;
};

/** Whether a series is drawn as a line: bar panels draw bars unless an override draws the series as a line. */
export const drawsSeriesLine = (chartType: string, drawStyle: SeriesDrawStyle | null): boolean =>
  drawStyle ? drawStyle === "line" : !BAR_CHART_TYPES.has(chartType);

const isOutOfRange = (text: string, max: number): boolean => {
  if (text.trim() === "") return false;
  const parsed = Number(text);
  return !Number.isFinite(parsed) || parsed < 0 || parsed > max;
};

/** The style fields whose typed value Save refuses; a field the dialog does not show is not checked. */
export const seriesStyleErrors = (draft: SeriesOverrideDraft, chartType: string) => {
  const styled = SERIES_STYLE_CHART_TYPES.has(chartType);
  return {
    lineWidth:
      styled &&
      drawsSeriesLine(chartType, draft.style.drawStyle) &&
      isOutOfRange(draft.style.lineWidth, MAX_SERIES_LINE_WIDTH),
    fillOpacity: styled && isOutOfRange(draft.style.fillOpacity, MAX_FILL_OPACITY),
  };
};

/** Writes a clamped value into an OInput's field: a model left at the same value does not re-render it. */
export const showClampedInputText = (inputRef: Ref<any>, text: string) =>
  nextTick(() => {
    const input = inputRef.value?.$el?.querySelector?.("input");
    if (input && input.value !== text) input.value = text;
  });

/** Why a regex override can never match, or null when it compiles (name overrides never fail). */
export const seriesPatternError = (draft: SeriesOverrideDraft): ValueMappingPatternError | null =>
  draft.matchBy === "regex" && draft.value !== "" ? valueMappingPatternError(draft.value) : null;

/** The stored entry for a draft with only the settings that are set; null when it matches or sets nothing. */
export const serializeSeriesOverride = (draft: SeriesOverrideDraft): SeriesOverrideEntry | null => {
  if (draft.value.trim() === "") return null;
  const config: SeriesOverrideEntry["config"] = [];
  if (draft.unit) {
    const customUnit = draft.unit === "custom" ? draft.unitCustom.trim() : "";
    config.push({ type: "unit", value: { unit: draft.unit, customUnit } });
  }
  const decimals = parseDecimals(draft.decimals);
  if (decimals !== null) config.push({ type: "decimals", value: decimals });
  const displayName = draft.displayName.trim();
  if (displayName) config.push({ type: "display_name", value: displayName });
  if (draft.color) config.push({ type: "series_color", value: draft.color });
  const thresholds = cloneThresholds(draft.thresholds);
  if (thresholds) config.push({ type: "thresholds", value: thresholds });
  if (draft.valueMappings?.length) {
    config.push({ type: "value_mappings", value: JSON.parse(JSON.stringify(draft.valueMappings)) });
  }
  config.push(...seriesStyleConfigItems(draft.style));
  if (!config.length) return null;
  return { field: { matchBy: STORED_MATCH[draft.matchBy], value: draft.value }, config };
};

export const serializeSeriesOverrides = (drafts: SeriesOverrideDraft[]): SeriesOverrideEntry[] =>
  drafts
    .map((draft) => serializeSeriesOverride(draft))
    .filter((entry): entry is SeriesOverrideEntry => entry !== null);

/** Each query-numbered series' drawn name mapped to the name it had before its number. */
export const getSeriesMatchNames = (options: any): Record<string, string> =>
  Object.fromEntries(
    (Array.isArray(options?.series) ? options.series : [])
      .filter((s: any) => typeof s?.name === "string" && typeof s?._matchName === "string")
      .map((s: any) => [s.name, s._matchName]),
  );

/** Legend series names of converted chart options, read per chart type like Color by series; state-timeline rows come from `extras.rowEntities`. */
export const getLegendSeriesNames = (options: any, chartType: string, extras?: any): string[] => {
  const series: any[] = Array.isArray(options?.series) ? options.series : [];
  let names: unknown[];
  if (chartType === "pie" || chartType === "donut") {
    names = (series[0]?.data ?? []).map((item: any) => item?.name);
  } else if (chartType === "gauge") {
    names = series.map((s: any) => s?.data?.[0]?.name);
  } else if (chartType === "bar-gauge") {
    // The bars are the categories; the trailing label series holds bare numbers.
    const axes = [options?.yAxis, options?.xAxis].flat();
    names = axes.find((axis: any) => axis?.type === "category")?.data ?? [];
  } else if (isRowTimeline(chartType)) {
    names = extras?.rowEntities ?? [];
  } else if (chartType === "metric") {
    // `_metricLabel` is drawn and may hold a display name; overrides match `_metricName`.
    names = series.map((s: any) => s?._metricName ?? s?._metricLabel);
  } else {
    names = series.map((s: any) => s?.name);
  }
  const unique = new Set<string>();
  for (const name of names) {
    if (typeof name === "string" && name !== "") unique.add(name);
  }
  // A plain PromQL bar is one unnamed series whose categories are the series names.
  if (!unique.size && (chartType === "bar" || chartType === "h-bar")) {
    const axes = [options?.yAxis, options?.xAxis].flat();
    const categories = axes.find((axis: any) => axis?.type === "category")?.data ?? [];
    for (const name of categories) {
      if (typeof name === "string" && name !== "") unique.add(name);
    }
  }
  return [...unique];
};

/** Names of a PromQL metric panel's values, built the way the converter names them (its options carry no label). */
export const getPromqlMetricSeriesNames = async (
  source: SeriesOverridePreviewSource,
  store: any,
): Promise<string[]> => {
  const [
    { alignShiftedPromQLResults, METRIC_MAX_CELLS },
    { buildPromqlSeriesNames },
    { legendFallbackOf, legendExprOf },
    cache,
  ] = await Promise.all([
    import("@/utils/dashboard/convertPromQLData"),
    import("@/utils/dashboard/promql/shared/legendBuilder"),
    import("@/utils/dashboard/promql/formula"),
    import("@/utils/semanticGroupsCache"),
  ]);
  const { data, parentQueryIndex, nameSuffixes } = alignShiftedPromQLResults(
    source.data,
    source.metadata,
    source.resultMetaData,
  );
  const queries = source.panelSchema?.queries;
  // Same per-query series cap as the converter, since the cap decides which labels tell series apart.
  const maxSeries = store?.state?.zoConfig?.max_dashboard_series ?? 100;
  const primaries = data.filter((q: any, i: number) => !nameSuffixes[i] && q?.result?.length > 0);
  const limit = primaries.length > 1 ? Math.floor(maxSeries / primaries.length) : maxSeries;
  const limited = data.map((q: any, i: number) =>
    nameSuffixes[i] || !q?.result ? q : { ...q, result: q.result.slice(0, limit) },
  );
  const names = buildPromqlSeriesNames(
    limited.map((q: any, i: number) => ({
      metrics: (q?.result ?? []).map((m: any) => m?.metric).filter(Boolean),
      template: queries?.[parentQueryIndex[i]]?.config?.promql_legend,
      fallback: legendFallbackOf(queries, parentQueryIndex[i]),
      expr: legendExprOf(queries, source.metadata, parentQueryIndex[i]),
    })),
    cache.getCachedSemanticGroups(store?.state?.selectedOrganization?.identifier ?? "") ?? [],
  );
  // One value per series, in the converter's order and under its cell cap.
  const cellNames = limited
    .flatMap((q: any, i: number) =>
      (q?.result ?? []).map((metric: any) => {
        const name = names.get(metric.metric) ?? "";
        return nameSuffixes[i] ? `${name} (${nameSuffixes[i]})` : name;
      }),
    )
    .slice(0, METRIC_MAX_CELLS);
  return [...new Set<string>(cellNames.filter(Boolean))];
};

/** The source as PanelSchemaRenderer converts it: hidden queries dropped from data, schema and metadata alike. */
export const withoutHiddenQueries = (
  source: SeriesOverridePreviewSource,
): SeriesOverridePreviewSource => {
  const hidden = source.hiddenQueries ?? [];
  if (!hidden.length || !Array.isArray(source.data)) return source;
  const metaQueries = source.metadata?.queries;
  // A query's time-shifted results sit beside it, so an array index is not a query index.
  const queryIndexAt = (index: number) => metaQueries?.[index]?.panelQueryIndex ?? index;
  const kept: number[] = source.data
    .map((_: unknown, index: number) => index)
    .filter((index: number) => !hidden.includes(queryIndexAt(index)));
  const keep = (list: any) => (Array.isArray(list) ? kept.map((index) => list[index]) : list);
  const queries = source.panelSchema?.queries;
  const isSql = source.panelSchema?.queryType !== "promql" && Array.isArray(queries);
  const shown = isSql
    ? queries.map((_: unknown, index: number) => index).filter((i: number) => !hidden.includes(i))
    : [];
  // SQL reads a result's query among the shown ones and numbers its series by the panel's.
  const metaAt = (index: number) =>
    isSql
      ? { ...metaQueries[index], panelQueryIndex: shown.indexOf(queryIndexAt(index)) }
      : metaQueries[index];
  return {
    ...source,
    data: keep(source.data),
    metadata: Array.isArray(metaQueries)
      ? { ...source.metadata, queries: kept.map(metaAt) }
      : source.metadata,
    resultMetaData: keep(source.resultMetaData),
    ...(isSql && {
      panelSchema: {
        ...source.panelSchema,
        queries: shown.map((index: number) => queries[index]),
        panelQueryIndexes: shown,
      },
    }),
  };
};

const isEmptyList = (list: unknown) => !Array.isArray(list) || list.length === 0;

/** True for the unnamed all-null series a time-series converter adds to hold annotation marks. */
export const isEmptyAnnotationHolder = (series: any): boolean =>
  !!series &&
  !series.name &&
  (series.markLine !== undefined || series.markArea !== undefined) &&
  isEmptyList(series.markLine?.data) &&
  isEmptyList(series.markArea?.data) &&
  Array.isArray(series.data) &&
  series.data.every((point: any) => (Array.isArray(point) ? point[1] : point) == null);

// The preview draws no annotations, and an empty holder reads as an extra NaN series to the chart's aria text.
const withoutEmptyAnnotationHolders = (result: any) => {
  const series = result?.options?.series;
  if (!Array.isArray(series) || !series.some(isEmptyAnnotationHolder)) return result;
  return {
    ...result,
    options: { ...result.options, series: series.filter((s: any) => !isEmptyAnnotationHolder(s)) },
  };
};

const hasPreviewData = (source: SeriesOverridePreviewSource | null | undefined) =>
  !!source?.panelSchema && Array.isArray(source.data) && source.data.length > 0;

const convertWithOverrides = async (
  source: SeriesOverridePreviewSource,
  overrides: SeriesOverrideEntry[],
  store: any,
  chartPanelRef: { value: HTMLElement | null },
) => {
  const { convertPanelData } = await import("@/utils/dashboard/convertPanelData");
  // A copy, so neither the converters nor the draft can touch the schema the editor renders.
  const schema = JSON.parse(JSON.stringify(source.panelSchema));
  schema.config = schema.config ?? {};
  const merged = withSeriesOverrideEntries(schema.config.override_config, overrides);
  if (merged.length > 0) schema.config.override_config = merged;
  else delete schema.config.override_config;
  return convertPanelData(
    schema,
    source.data,
    store,
    chartPanelRef,
    null,
    { value: source.resultMetaData ?? [] },
    source.metadata ?? {},
    { height: "100%", width: "100%" },
    { value: [] },
    false,
  );
};

/** The legend names of the panel's data before any override, and the earlier names of query-numbered series. */
export const readOriginalNames = async (
  source: SeriesOverridePreviewSource,
  chartType: string,
  store: any,
): Promise<{ names: string[]; matchNames: Record<string, string> }> => {
  if (chartType === "metric" && source.panelSchema?.queryType === "promql") {
    return { names: await getPromqlMetricSeriesNames(source, store), matchNames: {} };
  }
  const probe = document.createElement("div");
  Object.defineProperties(probe, {
    offsetWidth: { value: NAME_PROBE_SIZE.width },
    offsetHeight: { value: NAME_PROBE_SIZE.height },
  });
  const result = await convertWithOverrides(source, [], store, { value: probe });
  return {
    names: getLegendSeriesNames(result?.options, chartType, result?.extras),
    matchNames: getSeriesMatchNames(result?.options),
  };
};

/** Converts the editor's fetched data twice: without overrides for the original legend names, and with the draft for the preview. */
export const useSeriesOverridePreview = (options: {
  active: Ref<boolean>;
  source: Ref<SeriesOverridePreviewSource | null | undefined>;
  chartType: Ref<string>;
  overrides: Ref<SeriesOverrideEntry[]>;
  chartPanelRef: Ref<HTMLElement | null>;
}) => {
  const store = useStore();
  const baseNames = ref<string[] | null>(null);
  const baseMatchNames = ref<Record<string, string>>({});
  const previewData = shallowRef<any>(null);
  let baseGeneration = 0;
  let previewGeneration = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const visibleSource = computed(() =>
    options.source.value ? withoutHiddenQueries(options.source.value) : null,
  );

  watch(
    [options.active, visibleSource],
    async ([active, source]) => {
      const generation = ++baseGeneration;
      if (!active || !hasPreviewData(source)) {
        baseNames.value = null;
        baseMatchNames.value = {};
        return;
      }
      try {
        const original = await readOriginalNames(source!, options.chartType.value, store);
        if (generation !== baseGeneration) return;
        baseNames.value = original.names;
        baseMatchNames.value = original.matchNames;
      } catch {
        if (generation === baseGeneration) {
          baseNames.value = null;
          baseMatchNames.value = {};
        }
      }
    },
    { immediate: true },
  );

  const renderPreview = async () => {
    const generation = ++previewGeneration;
    const source = visibleSource.value;
    const element = options.chartPanelRef.value;
    if (!options.active.value || !hasPreviewData(source) || !element) {
      previewData.value = null;
      return;
    }
    try {
      const result = await convertWithOverrides(source!, options.overrides.value, store, {
        value: element,
      });
      if (generation === previewGeneration) {
        previewData.value = result?.options ? withoutEmptyAnnotationHolders(result) : null;
      }
    } catch {
      if (generation === previewGeneration) previewData.value = null;
    }
  };

  watch(
    [
      options.active,
      visibleSource,
      options.chartPanelRef,
      () => JSON.stringify(options.overrides.value),
    ],
    () => {
      if (timer) clearTimeout(timer);
      if (!options.active.value) {
        previewGeneration++;
        previewData.value = null;
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        renderPreview();
      }, PREVIEW_DEBOUNCE_MS);
    },
    { immediate: true },
  );

  onBeforeUnmount(() => {
    if (timer) clearTimeout(timer);
    baseGeneration++;
    previewGeneration++;
  });

  return { baseNames, baseMatchNames, previewData };
};
