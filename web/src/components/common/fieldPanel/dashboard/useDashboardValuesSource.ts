// Copyright 2026 OpenObserve Inc.

import { computed, onScopeDispose, ref, watch, type ComputedRef } from "vue";
import { useStore } from "vuex";
import { useI18nTyped } from "@/types/i18n";
import useFieldValuesStream, { enrichmentValuesRange } from "@/composables/useFieldValuesStream";
import { buildFieldValuesRequest } from "../fieldValuesRequest";
import { streamTypeOfAlias } from "@/utils/dashboard/dashboardAutoQueryBuilder";
import type { PanelField, ValuesRequest } from "../fieldPanel.types";
import type { DashboardFieldRow } from "./dashboardFieldRows";
import type { DashboardPanelState } from "./dashboardPanelState";
import {
  builderWhereFor,
  collectValueFilters,
  removeValueFilter,
  writeValueFilter,
} from "./dashboardValueFilters";

interface TimeRange {
  start_time: number;
  end_time: number;
}

// Builder filters change per keystroke; open lists follow them once typing pauses.
const FILTER_SETTLE_MS = 500;

export interface DashboardValuesOptions {
  panel: DashboardPanelState;
  rows: ComputedRef<DashboardFieldRow[]>;
  /** The query is built from fields, so its filter scopes the values and a picked value lands in it. */
  builderMode: ComputedRef<boolean>;
  /** The panel's range in microseconds, or null before the page's date picker has reported one. */
  timeRange: () => TimeRange | null;
}

export function useDashboardValuesSource(options: DashboardValuesOptions) {
  const { panel } = options;
  const store = useStore();
  const { t } = useI18nTyped();
  const pageSize = () => store.state.zoConfig?.query_values_default_num || 10;

  const {
    fieldValues,
    fieldValuesFinalizedValues,
    fetchFieldValues,
    fetchMoreFieldValues,
    isFetchSettled,
    rememberUnfiltered,
    restoreUnfiltered,
    forgetUnfiltered,
    cancelFieldStream,
    resetFieldValues,
  } = useFieldValuesStream(t);

  const currentQuery = () => panel.data.queries[panel.layout.currentQueryIndex];
  const rowByKey = (key: string) => options.rows.value.find((row) => row._uid === key);

  const expandedFields = ref<string[]>([]);
  const sizePerField = ref<Record<string, number>>({});
  const keywordPerField = ref<Record<string, string>>({});
  const pinnedRange = ref<Record<string, TimeRange>>({});
  // What each open field's values were fetched for, so a change to any of it fetches them again.
  const fetchedContext = ref<Record<string, { base: string; where: string; streamType: string }>>(
    {},
  );

  // The builder filter speaks in join aliases once the query joins, which a single-stream values query cannot resolve.
  const whereFor = (row: DashboardFieldRow): string => {
    if (!options.builderMode.value || currentQuery()?.joins?.length) return "";
    return builderWhereFor(panel, row.name);
  };

  const rowStreamType = (row: DashboardFieldRow): string =>
    streamTypeOfAlias(currentQuery(), row.streamAlias) ?? "logs";

  // The panel's stream list holds only its own type, so a joined stream's stats come with its schema.
  const statsOf = (row: DashboardFieldRow) =>
    row.streamAlias
      ? panel.meta.streamFields.groupedFields?.find(
          (group) => group.stream_alias === row.streamAlias,
        )?.stats
      : panel.meta.stream.streamResults?.find((s) => s.name === row.stream)?.stats;

  // An enrichment table holds no live data, so its values are read around its documents instead of the panel's range.
  const fetchRangeOf = (row: DashboardFieldRow): { startTime: number; endTime: number } | null => {
    if (rowStreamType(row) === "enrichment_tables") {
      const stats = statsOf(row);
      if (stats?.doc_time_min !== undefined && stats.doc_time_max !== undefined) {
        return enrichmentValuesRange({
          doc_time_min: stats.doc_time_min,
          doc_time_max: stats.doc_time_max,
        });
      }
    }
    const range = pinnedRange.value[row._uid];
    return range ? { startTime: range.start_time, endTime: range.end_time } : null;
  };

  const requestFieldValues = (
    row: DashboardFieldRow,
    size: number,
    keyword?: string,
    fetch: typeof fetchFieldValues = fetchFieldValues,
  ) => {
    const range = fetchRangeOf(row);
    const stream = row.stream ?? "";
    // Without a range the request would be refused, so the list settles empty instead.
    if (!range || !stream) {
      resetFieldValues(row._uid);
      return;
    }
    const where = fetchedContext.value[row._uid]?.where ?? whereFor(row);
    fetch(
      buildFieldValuesRequest({
        field: row.name,
        stream,
        streamType: rowStreamType(row),
        startTime: range.startTime,
        endTime: range.endTime,
        size,
        where,
        keyword,
      }),
      row._uid,
    );
  };

  const baseContextOf = (row: DashboardFieldRow) => {
    const range = options.timeRange();
    return [row.stream, rowStreamType(row), range?.start_time, range?.end_time].join("|");
  };

  const startFieldValues = (row: DashboardFieldRow, keyword: string, keepValues = false) => {
    const key = row._uid;
    fetchedContext.value[key] = {
      base: baseContextOf(row),
      where: whereFor(row),
      streamType: rowStreamType(row),
    };
    keywordPerField.value[key] = keyword;
    sizePerField.value[key] = pageSize();
    delete fieldValuesFinalizedValues.value[key];
    cancelFieldStream(key);
    resetFieldValues(key, true, keepValues);
    requestFieldValues(row, pageSize(), keyword);
  };

  const openField = (field: PanelField) => {
    const row = field as DashboardFieldRow;
    const key = row._uid;
    const range = options.timeRange();
    if (range) pinnedRange.value[key] = range;
    if (!expandedFields.value.includes(key)) expandedFields.value = [...expandedFields.value, key];
    forgetUnfiltered(key);
    startFieldValues(row, "");
  };

  const closeField = (key: string) => {
    cancelFieldStream(key);
    forgetUnfiltered(key);
    delete sizePerField.value[key];
    delete keywordPerField.value[key];
    delete pinnedRange.value[key];
    delete fetchedContext.value[key];
    resetFieldValues(key);
    expandedFields.value = expandedFields.value.filter((id) => id !== key);
  };

  // Clearing the search puts back the list it started from, so no request is sent.
  const searchValues = (key: string, term: string) => {
    const row = rowByKey(key);
    if (!row) return;
    if (!term) {
      const size = restoreUnfiltered(key);
      if (size !== null) {
        sizePerField.value[key] = size;
        keywordPerField.value[key] = "";
        return;
      }
    } else {
      rememberUnfiltered(key, sizePerField.value[key] ?? pageSize());
    }
    startFieldValues(row, term);
  };

  const loadMoreValues = (key: string) => {
    const row = rowByKey(key);
    if (!row || !isFetchSettled(key)) return;
    const previous = sizePerField.value[key] ?? pageSize();
    const size = previous + pageSize();
    sizePerField.value[key] = size;
    requestFieldValues(row, size, keywordPerField.value[key], (request, stateKey) =>
      fetchMoreFieldValues(request, stateKey, () => {
        sizePerField.value[key] = previous;
      }),
    );
  };

  // A row that left the list closes; one whose stream, filter, joins or range moved is fetched again.
  const refreshOpenFields = () => {
    for (const key of expandedFields.value) {
      const row = rowByKey(key);
      const fetched = fetchedContext.value[key];
      // Rows outlive a type change until the new stream's schema lands, so a refetch would pair the old stream with the new type.
      if (!row || (fetched && fetched.streamType !== rowStreamType(row))) {
        closeField(key);
        continue;
      }
      if (fetched?.base === baseContextOf(row) && fetched.where === whereFor(row)) continue;
      const range = options.timeRange();
      if (range) pinnedRange.value[key] = range;
      else delete pinnedRange.value[key];
      startFieldValues(row, keywordPerField.value[key] ?? "", true);
    }
  };

  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  onScopeDispose(() => clearTimeout(settleTimer));

  // A moved stream, type or range, or a row that left, refreshes at once; a filter-only change waits for typing to pause.
  const onContextChange = () => {
    clearTimeout(settleTimer);
    const baseMoved = expandedFields.value.some((key) => {
      const row = rowByKey(key);
      return !row || baseContextOf(row) !== fetchedContext.value[key]?.base;
    });
    if (baseMoved) refreshOpenFields();
    else settleTimer = setTimeout(refreshOpenFields, FILTER_SETTLE_MS);
  };

  watch(
    () =>
      expandedFields.value
        .map((key) => {
          const row = rowByKey(key);
          return row ? `${key}=${baseContextOf(row)}|${whereFor(row)}` : key;
        })
        .join("\n"),
    onContextChange,
  );

  const valuesRequest = (field: PanelField): ValuesRequest => {
    const row = field as DashboardFieldRow;
    const pinned = pinnedRange.value[row._uid] ?? options.timeRange();
    const range =
      fetchRangeOf(row) ??
      (pinned ? { startTime: pinned.start_time, endTime: pinned.end_time } : null);
    return {
      streamName: row.stream ?? "",
      streamType: rowStreamType(row),
      startTime: range?.startTime ?? 0,
      endTime: range?.endTime ?? 0,
      whereClause: fetchedContext.value[row._uid]?.where ?? whereFor(row),
    };
  };

  const columnOf = (row: DashboardFieldRow) => ({ field: row.name, streamAlias: row.streamAlias });

  const activeFilters = computed(() =>
    collectValueFilters(
      currentQuery()?.fields?.filter,
      options.rows.value
        .filter((row) => !row.isGroup && row.isSchemaField)
        .map((row) => ({ key: row._uid, column: columnOf(row) })),
    ),
  );

  const addValueFilters = (key: string, include: string[], exclude: string[]) => {
    const row = rowByKey(key);
    const query = currentQuery();
    if (!row || !query || (!include.length && !exclude.length)) return;
    writeValueFilter(query, columnOf(row), include, exclude, row.dataType);
  };

  const removeFieldFilter = (key: string) => {
    const row = rowByKey(key);
    const query = currentQuery();
    if (row && query) removeValueFilter(query, columnOf(row));
  };

  return {
    expandedFields,
    fieldValues,
    activeIncludeValues: computed(() => activeFilters.value.include),
    activeExcludeValues: computed(() => activeFilters.value.exclude),
    valuesRequest,
    openField,
    closeField,
    searchValues,
    loadMoreValues,
    addValueFilters,
    removeFieldFilter,
  };
}
