// Copyright 2026 OpenObserve Inc.

import { computed, ref, toRef, watch } from "vue";
import { useStore } from "vuex";
import { raw, useI18nTyped } from "@/types/i18n";
import useTraces, { DEFAULT_TRACE_COLUMNS } from "@/composables/useTraces";
import useFieldValuesStream, { stripFieldCondition } from "@/composables/useFieldValuesStream";
import useFieldGrouping from "@/composables/useFieldGrouping";
import { toast } from "@/lib/feedback/Toast/useToast";
import { logsUtils } from "@/composables/useLogs/logsUtils";
import { resolveTracesFilter } from "@/utils/traces/resolveTracesFilter";
import { SPAN_KIND_MAP } from "@/utils/traces/constants";
import { buildFieldValuesRequest } from "./fieldValuesRequest";
import { relaxConditions } from "@/utils/query/sqlFilterBuilder";
import { analyzeTracesSql, fieldValuesSource, filterHasSubquery } from "@/utils/traces/tracesSql";
import { activeScopePredicate, withScope } from "@/utils/traces/tracesScope";
import type { FieldObj } from "@/utils/fieldCategories";
import type { FieldValueEntry } from "@/composables/useFieldValuesStream";
import DurationPercentilesBody from "./DurationPercentilesBody.vue";
import type { ActiveFilterValues } from "./activeFilterValues";
import { quoteSqlIdentifierIfNeeded } from "@/utils/query/sqlIdentifiers";
import { readTracesActiveFilters, writeTracesValueFilters } from "./tracesValueFilters";
export { buildTracesValueFilter, tracesFilterField } from "./tracesValueFilters";
import { canonicalSql } from "./canonicalSql";
import { relativeRangeKey } from "./relativeRangeKey";
import { useRefreshQueue } from "./useRefreshQueue";
import { useStaleFieldCounts } from "./useStaleFieldCounts";
import type {
  ExpansionLoadState,
  FieldPanelSource,
  FieldValuesStatus,
  PanelField,
  StreamOption,
  ValuesRequest,
} from "./fieldPanel.types";

const STREAM_TYPE = "traces";

const DURATION_FIELD = "duration";

const SPAN_KIND_FIELD = "span_kind";

const UNSPECIFIED_SPAN_KIND = SPAN_KIND_MAP["0"];

/** Fixed head of the traces field list; the rest follows the schema order. */
const IMPORTANT_FIELDS = [
  "duration",
  "service_name",
  "span_status",
  "operation_name",
  "span_kind",
  "trace_id",
  "span_id",
  "reference_parent_span_id",
  "reference_parent_trace_id",
  "start_time",
];

/** Identifiers and raw timestamps have no useful top values. */
const NO_VALUES_FIELDS = new Set([
  "trace_id",
  "span_id",
  "reference_parent_span_id",
  "reference_parent_trace_id",
  "start_time",
  "end_time",
]);

const INTERNAL_TIME_FIELDS = ["_start_time_ns", "_end_time_ns"];

const EMPTY_SET: Set<string> = new Set();

// Column id "status" is the only one that differs from its stream field, span_status.
export const TRACES_LOCKED_FIELD_NAMES: Set<string> = new Set(
  DEFAULT_TRACE_COLUMNS.traces.map((id) => (id === "status" ? "span_status" : id)),
);

export interface TracesFieldSourceOptions {
  /** Routes a picker change through the page's confirm dialog before the stream is swapped. */
  onStreamChangeRequest: (name: string) => void;
  /** Rebuilds the result columns after the table column set changed. */
  onColumnsChange: () => void;
  /** Groups the Spans view by the field; the page runs the grouped search. */
  onGroupByChange: (field: string) => void;
}

export interface TracesFieldSource extends FieldPanelSource {
  /** Fetches every open field again once the page has the new stream's fields and query. */
  refreshOpenFieldValues: () => void;
  /** Records the query a run sends, so fields opened or recounted later read it, and stops every refresh. */
  noteRun: () => void;
  /** Marks each open field whose counts came from another query than the last run's. */
  markStaleFields: () => void;
}

export interface TracesSchemaRow {
  name: string;
  type?: string;
}

interface TimeRange {
  startTime: number;
  endTime: number;
}

/** The query a field's list was read with; load more, value search and the override page through it. */
interface PinnedQuery {
  stream: string;
  range: TimeRange;
  rangeKey: string;
  where: string;
  from: string | undefined;
  /** Tells a repeated request of the override apart from the one before it. */
  attempt: number | undefined;
}

interface PinnedRequest {
  query: PinnedQuery;
  offset: number;
  keyword: string;
}

interface QueryContext {
  range: TimeRange;
  /** A relative range is keyed by its period, so a re-run of "last 1 hour" is the same query; a calendar one also by its start. */
  rangeKey: string;
  where: string;
  typed: boolean;
  scope: string;
  from: string | undefined;
  stream: string;
}

/** Flat traces field list: important fields first, then the schema minus timestamp columns. */
export const buildTracesFieldList = (
  schema: TracesSchemaRow[],
  ftsKeys: Set<string>,
  timestampColumn: string,
): PanelField[] => {
  const ignored = new Set([timestampColumn, ...INTERNAL_TIME_FIELDS]);
  const types = new Map(schema.map((row) => [row.name, row.type ?? ""]));
  const toField = (name: string): PanelField => {
    const type = types.get(name) ?? "";
    return {
      name,
      type,
      dataType: type,
      ftsKey: ftsKeys.has(name),
      showValues: !NO_VALUES_FIELDS.has(name),
      isSchemaField: true,
    };
  };
  const seen = new Set(IMPORTANT_FIELDS);
  const rest: PanelField[] = [];
  for (const row of schema) {
    if (seen.has(row.name) || ignored.has(row.name)) continue;
    seen.add(row.name);
    rest.push(toField(row.name));
  }
  return [...IMPORTANT_FIELDS.map(toField), ...rest];
};

export const mapSpanKindValues = (values: FieldValueEntry[]): FieldValueEntry[] =>
  values.map((value) => ({
    ...value,
    key:
      value.key === null || value.key === undefined || value.key === ""
        ? UNSPECIFIED_SPAN_KIND
        : (SPAN_KIND_MAP[value.key] ?? value.key),
  }));

/** Typed SQL without the field's own condition or any OR group holding one; it may qualify the column with its FROM alias and test it with IN or IS. */
export const stripTypedFieldCondition = (where: string, fieldName: string): string => {
  if (!where.trim()) return "";
  const escaped = fieldName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `^(?:(?:"[^"]+"|\\w+)\\.)?"?${escaped}"?\\s*(?:[=!<>]|(?:not\\s+)?in\\b|is\\b)`,
    "i",
  );
  return relaxConditions(where.trim(), (condition) => pattern.test(condition)).trim();
};

export default function useTracesFieldSource(options: TracesFieldSourceOptions): TracesFieldSource {
  const store = useStore();
  const { t } = useI18nTyped();
  const { searchObj, tracesParser, updatedLocalLogFilterField } = useTraces();
  const { fnParsedSQL } = logsUtils();

  const defaultValuesCount = computed<number>(
    () => store.state.zoConfig?.query_values_default_num || 10,
  );
  const showFtsFieldValues = computed<boolean>(
    () => store.state.zoConfig?.show_fts_field_values ?? false,
  );

  const streamName = computed<string>(() => searchObj.data.stream.selectedStream?.value ?? "");
  const streams = computed<StreamOption[]>(() =>
    (searchObj.data.stream.streamLists as { label: string; value: string }[]).map((stream) => ({
      label: raw(stream.label),
      value: stream.value,
    })),
  );
  const selectedStreams = computed(() => (streamName.value ? [streamName.value] : []));
  const streamType = ref(STREAM_TYPE);

  const selectStreams = (names: string[]) => {
    const next = names[0] ?? "";
    if (!next || next === streamName.value) return;
    options.onStreamChangeRequest(next);
  };

  const flatFields = computed<PanelField[]>(() =>
    (searchObj.data.stream.selectedStreamFields as Record<string, unknown>[])
      .filter((field) => !field.label)
      .map((field) => {
        const name = String(field.name);
        const type = String(field.dataType ?? field.type ?? "");
        return {
          ...field,
          name,
          type,
          dataType: type,
          ftsKey: field.ftsKey === true,
          isSchemaField: field.isSchemaField !== false,
          showValues: field.showValues !== false,
          columnLocked: TRACES_LOCKED_FIELD_NAMES.has(name),
        } as PanelField;
      }),
  );

  // Created in setup because it needs the injection context; the page is kept alive across an org switch.
  const {
    contextLoaded,
    loadGroupingContext,
    reset: resetGrouping,
    groupFields,
  } = useFieldGrouping({ fallbackGroups: true });
  const groupingPending = ref(false);
  let groupingLoadId = 0;
  // Grouping is best effort: a failed load leaves the list flat and only warns.
  const loadGrouping = () => {
    const id = ++groupingLoadId;
    groupingPending.value = true;
    loadGroupingContext(STREAM_TYPE)
      .catch((error: unknown) => {
        if (id !== groupingLoadId) return;
        toast({
          variant: "warning",
          message: t("traces.semanticGroupsLoadFailed", {
            error: error instanceof Error ? error.message : String(error),
          }),
        });
      })
      .finally(() => {
        if (id === groupingLoadId) groupingPending.value = false;
      });
  };
  loadGrouping();
  watch(
    () => store.state.selectedOrganization?.identifier,
    () => {
      resetGrouping();
      loadGrouping();
    },
  );

  const fields = computed<PanelField[]>(() => {
    if (!contextLoaded.value) return flatFields.value;
    const fieldObjs: FieldObj[] = flatFields.value.map((field) => ({
      ...field,
      isInterestingField: false,
      group: "",
      streams: [],
    }));
    try {
      return groupFields(fieldObjs).map(
        (row) =>
          ({
            ...row,
            isGroup: !!row.label,
            groupName: row.label ? row.name : undefined,
          }) as PanelField,
      );
    } catch {
      return flatFields.value;
    }
  });

  // Waits for the grouping config so the list does not render flat and then regroup.
  const loading = computed(
    () =>
      searchObj.loadingStream ||
      groupingPending.value ||
      (searchObj.meta.loadingFields && flatFields.value.length === 0),
  );

  const search = computed<string>({
    get: () => searchObj.data.stream.filterField,
    set: (value) => {
      searchObj.data.stream.filterField = value;
    },
  });
  const setSearch = (value: string) => {
    search.value = value;
  };

  // Collapse state is keyed by stream so a remount or the mobile drawer keeps it.
  const collapsedByStream = ref<Record<string, Set<string>>>({});
  const collapsedGroups = computed<Set<string>>({
    get: () => collapsedByStream.value[streamName.value] ?? EMPTY_SET,
    set: (groups) => {
      collapsedByStream.value[streamName.value] = groups;
    },
  });
  const toggleGroup = (group: string) => {
    const next = new Set(collapsedGroups.value);
    if (next.has(group)) next.delete(group);
    else next.add(group);
    collapsedGroups.value = next;
  };

  const tableColumns = computed<string[]>(() => searchObj.data.stream.selectedFields);

  // The trace key fields stay listed on the defined-schema tab even when the schema leaves them out.
  const definedSchemaFields = computed<string[] | null>(() => {
    const defined: string[] = searchObj.data.stream.userDefinedSchema ?? [];
    if (!defined.length) return null;
    return [...new Set([...defined, ...IMPORTANT_FIELDS])];
  });

  const persistColumns = () => {
    updatedLocalLogFilterField(searchObj.meta.searchMode === "spans" ? "spans" : "traces");
    options.onColumnsChange();
  };

  const toggleColumn = (field: PanelField) => {
    const columns = searchObj.data.stream.selectedFields;
    const index = columns.indexOf(field.name);
    if (index === -1) columns.push(field.name);
    else columns.splice(index, 1);
    persistColumns();
  };

  const resetColumns = () => {
    searchObj.data.stream.selectedFields = [
      ...DEFAULT_TRACE_COLUMNS[searchObj.meta.searchMode === "spans" ? "spans" : "traces"],
    ];
    persistColumns();
  };

  // The values API reads the stream itself, so a typed alias is dropped; a JOIN's names may belong to either side, and the values API drops a WITH query's WHERE, so both read the stream.
  const typedSql = computed(() => {
    if (!searchObj.meta.sqlMode) return null;
    const analyzed = analyzeTracesSql(searchObj.data.editorValue ?? "", tracesParser.value);
    if (analyzed.join || analyzed.withClause)
      return { where: "", fromClause: "", wholeStream: true };
    const { from, where } = fieldValuesSource(analyzed);
    // The values API also drops the WHERE when FROM is a subquery.
    return { where, fromClause: from, wholeStream: analyzed.fromSubquery };
  });

  // The editor holds a bare WHERE; durations and span kinds are rewritten to what the stream stores.
  const whereClause = computed<string>(() =>
    typedSql.value
      ? typedSql.value.where
      : resolveTracesFilter(searchObj.data.editorValue, tracesParser.value, streamName.value),
  );

  const fromFor = () => typedSql.value?.fromClause || undefined;

  const currentRange = (): TimeRange => ({
    startTime: searchObj.data.datetime.startTime,
    endTime: searchObj.data.datetime.endTime,
  });

  const liveContext = (): QueryContext => {
    const datetime = searchObj.data.datetime;
    return {
      range: currentRange(),
      rangeKey:
        datetime.type === "relative"
          ? relativeRangeKey(datetime.relativeTimePeriod, datetime.startTime)
          : `absolute:${datetime.startTime}-${datetime.endTime}`,
      where: whereClause.value,
      typed: !!typedSql.value,
      scope: activeScopePredicate(searchObj),
      from: fromFor(),
      stream: streamName.value,
    };
  };

  // The scope goes on last, so neither the field's removal nor the span_kind rewrite touches it.
  const whereFor = (fieldName: string, context: QueryContext = liveContext()) =>
    withScope(
      context.typed
        ? stripTypedFieldCondition(context.where, fieldName)
        : stripFieldCondition(context.where, fieldName),
      context.scope,
    );

  const comparableWhere = (where: string): string => {
    if (!where.trim()) return "";
    const parsed = fnParsedSQL(`SELECT * FROM "stream" WHERE ${where}`);
    return parsed.where ? canonicalSql(parsed.where) : where.trim();
  };

  // A field's list leaves out its own condition, so an edit to that condition alone changes nothing it reads.
  const readsSameCounts = (fieldName: string, pinned: PinnedQuery, run: QueryContext): boolean => {
    const wholeStream = `"${run.stream.replaceAll('"', '""')}"`;
    const where = whereFor(fieldName, run);
    return (
      pinned.stream === run.stream &&
      pinned.rangeKey === run.rangeKey &&
      (pinned.from ?? wholeStream) === (run.from ?? wholeStream) &&
      (pinned.where === where || comparableWhere(pinned.where) === comparableWhere(where))
    );
  };

  // Parsed from the raw editor text so span_kind labels match the labels the values list shows.
  const activeFilters = computed<ActiveFilterValues>(() =>
    readTracesActiveFilters(
      searchObj,
      fnParsedSQL,
      store.state.zoConfig?.all_fields_name || "_all",
      streamName.value,
    ),
  );
  const activeIncludeValues = computed(() => activeFilters.value.include);
  const activeExcludeValues = computed(() => activeFilters.value.exclude);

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

  const expandedFields = ref<string[]>([]);
  const fromPerField = ref<Record<string, number>>({});
  const keywordPerField = ref<Record<string, string>>({});
  const pinned = ref<Record<string, PinnedQuery>>({});
  const lastRun = ref<QueryContext | null>(null);
  const counts = useStaleFieldCounts<PinnedRequest>({
    fieldValues,
    matchesLastRun: (name) => {
      const run = lastRun.value;
      const query = pinned.value[name];
      return !run || run.stream !== streamName.value || !query || readsSameCounts(name, query, run);
    },
    saveRequest: (name) => ({
      query: pinned.value[name],
      offset: fromPerField.value[name] ?? 0,
      keyword: keywordPerField.value[name] ?? "",
    }),
    restoreRequest: (name, request) => {
      pinned.value[name] = request.query;
      fromPerField.value[name] = request.offset;
      keywordPerField.value[name] = request.keyword;
    },
    cancelRequest: cancelFieldStream,
  });
  const { clearStatus } = counts;

  // Counts follow the results on screen, so an edit not yet run does not change what a field reads.
  const runContext = (): QueryContext =>
    lastRun.value?.stream === streamName.value ? lastRun.value : liveContext();

  const pinQuery = (name: string, context: QueryContext = runContext(), attempt?: number) => {
    pinned.value[name] = {
      stream: context.stream,
      range: context.range,
      rangeKey: context.rangeKey,
      where: whereFor(name, context),
      from: context.from,
      attempt,
    };
  };

  const rangeFor = (fieldName: string) => pinned.value[fieldName]?.range ?? currentRange();

  const isExpandable = (field: PanelField) =>
    field.isSchemaField && field.showValues && !(field.ftsKey && !showFtsFieldValues.value);

  // Duration renders percentiles through its own component, so no values request is sent for it.
  const hasOverride = (name: string) => name === DURATION_FIELD;

  const requestFieldValues = (
    fieldName: string,
    from: number,
    keyword: string,
    fetch: typeof fetchFieldValues = fetchFieldValues,
  ) => {
    const stream = streamName.value;
    const where = pinned.value[fieldName]?.where ?? whereFor(fieldName);
    const range = rangeFor(fieldName);
    fetch(
      buildFieldValuesRequest({
        field: fieldName,
        stream,
        streamType: STREAM_TYPE,
        startTime: range.startTime,
        endTime: range.endTime,
        size: from + defaultValuesCount.value,
        from,
        where,
        fromClause: pinned.value[fieldName]?.from ?? fromFor(),
        keyword,
      }),
    );
  };

  const startFieldValues = (fieldName: string, keyword: string, keepValues = false) => {
    fromPerField.value[fieldName] = 0;
    keywordPerField.value[fieldName] = keyword;
    delete fieldValuesFinalizedValues.value[fieldName];
    cancelFieldStream(fieldName);
    resetFieldValues(fieldName, true, keepValues);
    requestFieldValues(fieldName, 0, keyword);
  };

  const openField = (field: PanelField) => {
    if (!isExpandable(field)) return;
    const name = field.name;
    clearStatus(name);
    pinQuery(name);
    if (!expandedFields.value.includes(name))
      expandedFields.value = [...expandedFields.value, name];
    forgetUnfiltered(name);
    if (hasOverride(name)) return;
    startFieldValues(name, "");
    counts.trackLoad(name);
  };

  const closeField = (name: string) => {
    cancelFieldStream(name);
    forgetUnfiltered(name);
    delete fromPerField.value[name];
    delete keywordPerField.value[name];
    delete pinned.value[name];
    clearStatus(name);
    resetFieldValues(name);
    expandedFields.value = expandedFields.value.filter((id) => id !== name);
  };

  // Clearing the search puts back the list it started from, so no request is sent.
  const searchValues = (name: string, term: string) => {
    if (!term) {
      const from = restoreUnfiltered(name);
      if (from !== null) {
        fromPerField.value[name] = from;
        keywordPerField.value[name] = "";
        return;
      }
    } else if (!keywordPerField.value[name]) {
      rememberUnfiltered(name, fromPerField.value[name] ?? 0);
    }
    startFieldValues(name, term);
  };

  const loadMoreValues = (name: string) => {
    if (!isFetchSettled(name)) return;
    const previous = fromPerField.value[name] ?? 0;
    const from = previous + defaultValuesCount.value;
    fromPerField.value[name] = from;
    requestFieldValues(name, from, keywordPerField.value[name] ?? "", (request, key) =>
      fetchMoreFieldValues(request, key, () => {
        fromPerField.value[name] = previous;
      }),
    );
  };

  // Open rows are keyed by field name, so they survive a stream switch; the override reloads from its request.
  const refreshOpenFieldValues = () => {
    if (!streamName.value) return;
    const names = new Set(flatFields.value.map((field) => field.name));
    for (const name of [...expandedFields.value]) {
      if (!names.has(name)) {
        closeField(name);
        continue;
      }
      clearStatus(name);
      pinQuery(name, liveContext());
      if (hasOverride(name)) {
        // The override may have reported this load before the marks were cleared.
        if (fieldValues.value[name]?.isLoading) counts.trackLoad(name);
        continue;
      }
      startFieldValues(name, keywordPerField.value[name] ?? "", true);
      counts.trackLoad(name);
    }
  };

  // Every run here is one the user started, so none leaves a refresh for the query before it running.
  const noteRun = () => {
    lastRun.value = liveContext();
    queue.stop();
  };

  const markStaleFields = () => expandedFields.value.forEach(counts.markStale);

  const drawnOverrides = new Set<string>();

  // The override loads itself, so its field's state is what it reports.
  const onExpansionLoad = (name: string, state: ExpansionLoadState | null) => {
    if (state) drawnOverrides.add(name);
    else drawnOverrides.delete(name);
    if (!expandedFields.value.includes(name)) return;
    if (!state) {
      // Its request died with it; a refresh the user asked for is sent once it is drawn again.
      if (counts.dropCount(name)) pinQuery(name);
      return;
    }
    if (!fieldValues.value[name]) resetFieldValues(name);
    Object.assign(fieldValues.value[name], state);
    if (state.isLoading) counts.trackLoad(name);
  };

  let attempts = 0;

  const refreshValues = (name: string) => {
    if (!expandedFields.value.includes(name)) return;
    if (hasOverride(name) && !drawnOverrides.has(name)) {
      // No old numbers are on screen, and the row loads this query once it is drawn.
      pinQuery(name);
      clearStatus(name);
      return;
    }
    forgetUnfiltered(name);
    counts.recount(name, () => {
      if (hasOverride(name)) {
        pinQuery(name, runContext(), ++attempts);
        resetFieldValues(name, true);
        return;
      }
      pinQuery(name);
      startFieldValues(name, keywordPerField.value[name] ?? "", true);
    });
  };

  const queue = useRefreshQueue({
    expandedFields,
    statusOf: counts.valuesStatus,
    refresh: refreshValues,
    cancel: counts.cancelRecount,
  });

  // The new stream's fields load only once its schema is in; the old stream's marks and queue must not wait for that.
  watch(streamName, () => {
    queue.stop();
    counts.clearAll();
  });

  const valuesStatus = (field: PanelField): FieldValuesStatus | null =>
    counts.valuesStatus(field.name);

  const valuesRequest = (field: PanelField): ValuesRequest => {
    const range = rangeFor(field.name);
    return {
      streamName: streamName.value,
      streamType: STREAM_TYPE,
      startTime: range.startTime,
      endTime: range.endTime,
      whereClause: pinned.value[field.name]?.where ?? whereFor(field.name),
      attempt: pinned.value[field.name]?.attempt,
    };
  };

  const expansionOverride = (field: PanelField) =>
    hasOverride(field.name) ? DurationPercentilesBody : null;

  const valueMapper = (field: PanelField, values: FieldValueEntry[]) =>
    field.name === SPAN_KIND_FIELD ? mapSpanKindValues(values) : values;

  // The values API drops a WHERE holding a subquery, so those counts also cover the whole stream.
  const countsWholeStream = computed(
    () => !!typedSql.value?.wholeStream || filterHasSubquery(whereClause.value, tracesParser.value),
  );

  const valuesCaption = () => ({
    text: countsWholeStream.value
      ? t("traces.results.fieldValueCountsWholeStreamCaption")
      : t("traces.results.fieldValueCountsCaption"),
    testId: "traces-field-values-count-caption",
  });

  const addFilter = (expression: string) => {
    const fieldAndRest = expression.match(/^([^=!<>\s()"]+)(\s*(?:!=|=)\s*.*)$/);
    searchObj.data.stream.addToFilter = fieldAndRest
      ? `${quoteSqlIdentifierIfNeeded(fieldAndRest[1])}${fieldAndRest[2]}`
      : expression;
  };

  const addValueFilters = (name: string, include: string[], exclude: string[]) =>
    writeTracesValueFilters(searchObj, name, include, exclude);

  const removeFieldFilter = (name: string) => {
    searchObj.data.stream.removeFilterField = name;
  };

  // The search bar refuses a tick it cannot write; the panel then re-reads its ticks from the SQL.
  const refusedPicks = toRef(searchObj.data.stream, "refusedSqlPicks");

  const filterBlockedReason = computed(() =>
    searchObj.meta.sqlMode ? t("traces.sqlMode.putConditionInWhere") : null,
  );

  const groupedField = computed<string>(() => searchObj.meta.groupBy ?? "");

  // Group by runs on the filter's span list only, and a header row or the timestamp names no group.
  const groupByOffered = (field: PanelField) =>
    searchObj.meta.searchMode === "spans" &&
    !searchObj.meta.sqlMode &&
    !field.isGroup &&
    field.isSchemaField &&
    field.name !== store.state.zoConfig?.timestamp_column;

  // Re-picking the grouped field would re-run the same query for the same groups.
  const groupBy = (name: string) => {
    if (name !== groupedField.value) options.onGroupByChange(name);
  };

  return {
    streams,
    selectedStreams,
    streamType,
    fields,
    loading,
    groupingMode: "semantic",
    search,
    collapsedGroups,
    expandedFields,
    fieldValues,
    activeIncludeValues,
    activeExcludeValues,
    tableColumns,
    definedSchemaFields,
    expansionOverride,
    onExpansionLoad,
    valueMapper,
    valuesCaption,
    valuesRequest,
    selectStreams,
    changeStreamType: () => {},
    setSearch,
    toggleGroup,
    openField,
    closeField,
    searchValues,
    loadMoreValues,
    addFilter,
    addValueFilters,
    removeFieldFilter,
    refusedPicks,
    filterBlockedReason,
    groupedField,
    groupByOffered,
    groupBy,
    toggleColumn,
    resetColumns,
    refreshOpenFieldValues,
    noteRun,
    markStaleFields,
    valueSearchTerm: (field) => keywordPerField.value[field.name] ?? "",
    valuesStatus,
    refreshAll: queue.refreshAll,
    stopRefreshAll: queue.stop,
    refreshAllState: queue.refreshAllState,
  };
}
