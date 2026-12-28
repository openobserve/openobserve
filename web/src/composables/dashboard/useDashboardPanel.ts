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

import { reactive, computed, watch, onBeforeMount } from "vue";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import { useStore } from "vuex";
import useNotifications from "../useNotifications";
import { b64EncodeUnicode, isStreamingEnabled } from "@/utils/zincutils";
import {
  extractFields,
  extractGroupByAliases,
  getStreamNameFromQuery,
  isTimeField,
} from "@/utils/query/sqlUtils";
import { HOSTMAP_MAX_GROUP_LEVELS } from "@/utils/dashboard/convertHostmapData";
import { maxParenDepth, SQL_PARSE_MAX_DEPTH } from "@/utils/query/sqlComplexity";
import { validatePanel } from "@/utils/dashboard/panelValidation";
import { CUSTOM_QUERY_CHART_TYPES } from "@/utils/dashboard/constants";
import { collapseBoxplotSummaryColumns } from "@/utils/dashboard/boxplotStats";
import {
  getCustomQueryColumnNames,
  isCustomQueryColumnMissing,
} from "@/utils/dashboard/customQueryColumns";
import useStreams from "../useStreams";
import useValuesWebSocket from "./useValuesWebSocket";
import queryService from "@/services/search";
import { streamSchemaQuery } from "@/services/stream.queries";
import { queryClient } from "@/composables/query/queryClient";
import { getFieldValuesForSuggestion, requestFieldValues } from "@/composables/fieldValueStore";
import logsUtils from "../useLogs/logsUtils";
import {
  buildSQLChartQuery,
  geoMapChart,
  joinStreamTypeOf,
  mapChart,
  sankeyChartQuery,
  streamTypeOfAlias,
} from "@/utils/dashboard/dashboardAutoQueryBuilder";
import { isCustomSqlPanel, isFlowChart } from "@/utils/dashboard/chartTypeGroups";
import { usePanelFields } from "@/composables/dashboard/usePanelFields";
import { usePanelAggregation } from "@/composables/dashboard/usePanelAggregation";
import {
  DEFAULT_SQL_X_FIELD,
  DEFAULT_SQL_Y_FIELD_COUNT,
  buildDefaultBuilderFields,
} from "@/utils/dashboard/defaultFields";
import {
  getDefaultDashboardPanelData,
  getDefaultCustomChartText,
} from "@/composables/dashboard/useDashboardPanelDefaults";
let parser: any;

const dashboardPanelDataObj: any = {};

// Read-only handle on a page's shared panel state for callers that must not
// register this composable's watchers (SearchBar reading the build page).
export const getPanelDataForPageKey = (pageKey: string) => dashboardPanelDataObj[pageKey] ?? null;

const useDashboardPanelData = (pageKey: string = "dashboard", t: TranslateFn) => {
  const store = useStore();
  const { showErrorNotification } = useNotifications();
  const { getStream } = useStreams(t);
  const valuesWebSocket = useValuesWebSocket();

  // Initialize the state for this page key if it doesn't already exist
  if (!dashboardPanelDataObj[pageKey]) {
    dashboardPanelDataObj[pageKey] = reactive({
      ...getDefaultDashboardPanelData(store),
    });
  }

  const dashboardPanelData = reactive(dashboardPanelDataObj[pageKey]);

  // Auto shows exactly the labels a saved panel already stores, so a panel without a mode can adopt it.
  const ensureAxisLabelMode = () => {
    const config = dashboardPanelData.data?.config;
    if (config && config.axis_label_mode == null) config.axis_label_mode = "auto";
  };
  ensureAxisLabelMode();
  watch(() => dashboardPanelData.data?.config?.axis_label_mode, ensureAxisLabelMode);

  const cleanupDraggingFields = () => {
    dashboardPanelData.meta.dragAndDrop.currentDragArea = null;
    dashboardPanelData.meta.dragAndDrop.targetDragIndex = -1;
    dashboardPanelData.meta.dragAndDrop.dragging = false;
    dashboardPanelData.meta.dragAndDrop.dragElement = null;
    dashboardPanelData.meta.dragAndDrop.dragSource = null;
    dashboardPanelData.meta.dragAndDrop.dragSourceIndex = null;
  };

  // get default queries
  const getDefaultQueries = () => {
    return getDefaultDashboardPanelData(store).data.queries;
  };

  const {
    promqlMode,
    isAddXAxisNotAllowed,
    isAddBreakdownNotAllowed,
    isAddYAxisNotAllowed,
    isAddZAxisNotAllowed,
    unsupportedAxes,
    generateLabelFromName,
    updateArrayAlias,
    addXAxisItem,
    addYAxisItem,
    addZAxisItem,
    addBreakDownAxisItem,
    addLatitude,
    addLongitude,
    addWeight,
    addMapName,
    addMapValue,
    addSource,
    addTarget,
    addValue,
    removeXAxisItemByIndex,
    removeYAxisItemByIndex,
    removeZAxisItemByIndex,
    removeBreakdownItemByIndex,
    removeFilterItem,
    removeLatitude,
    removeLongitude,
    removeWeight,
    removeMapName,
    removeMapValue,
    removeSource,
    removeTarget,
    removeValue,
    resetFields,
    removeXYFilters,
    setFieldsBasedOnChartTypeValidation,
    isPivotMode,
  } = usePanelFields({ dashboardPanelData, store, pageKey });

  const { resetAggregationFunction } = usePanelAggregation({
    dashboardPanelData,
    getDefaultQueries,
    getDefaultCustomChartText,
    getTimestampColumn: () => store?.state?.zoConfig?.timestamp_column || "_timestamp",
  });

  const addQuery = () => {
    const newQuery: any = {
      query: "",
      vrlFunctionQuery: "",
      vrlFunctionFieldList: [],
      // These types have no builder, and the query editor is read-only without customQuery.
      customQuery:
        CUSTOM_QUERY_CHART_TYPES.includes(dashboardPanelData.data.type) ||
        isCustomSqlPanel(dashboardPanelData.data.type),
      fields: {
        stream:
          dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields
            .stream,
        stream_type:
          dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields
            .stream_type,
        x: [],
        y: [],
        z: [],
        breakdown: [],
        promql_labels: [],
        promql_operations: [],
        filter: {
          filterType: "group",
          logicalOperator: "AND",
          conditions: [],
        },
        latitude: null,
        longitude: null,
        weight: null,
        name: null,
        value_for_maps: null,
        source: null,
        target: null,
        value: null,
      },
      config: {
        promql_legend: "",
        query_label: "",
        layer_type: "scatter",
        weight_fixed: 1,
        hide: false,
      },
    };
    // Seed the new query's default builder fields synchronously (mirrors the
    // first query) so the tab is fully configured the moment it becomes active —
    // an async seed would race with the user/test selecting a stream next.
    // PromQL gets the `${stream}{}` sample query; SQL gets chart-type-aware x/y.
    if (dashboardPanelData.data.queryType === "promql") {
      if (newQuery.fields.stream) {
        newQuery.query = `${newQuery.fields.stream}{}`;
      }
    } else {
      const { x, y } = buildDefaultBuilderFields(
        dashboardPanelData.data.type,
        newQuery.fields.stream_type,
        dashboardPanelData.meta?.streamFields?.groupedFields ?? [],
        newQuery.fields.stream,
      );
      newQuery.fields.x = x;
      newQuery.fields.y = y;
    }

    dashboardPanelData.data.queries.push(newQuery);
    // Initialize per-query field cache in meta
    getQueryFields(dashboardPanelData.data.queries.length - 1);
  };

  const removeQuery = (index: number) => {
    dashboardPanelData.data.queries.splice(index, 1);

    // Rebuild queryFields map with shifted indices
    const newQueryFields: Record<number, any> = {};
    Object.keys(dashboardPanelData.meta.queryFields).forEach((key) => {
      const i = Number(key);
      if (i < index) newQueryFields[i] = dashboardPanelData.meta.queryFields[i];
      else if (i > index) newQueryFields[i - 1] = dashboardPanelData.meta.queryFields[i];
    });
    dashboardPanelData.meta.queryFields = newQueryFields;

    // Fix hiddenQueries indices after removal. Old saved dashboards may not
    // have this property — initialize to an empty array if missing.
    const hidden = dashboardPanelData.layout.hiddenQueries || [];
    dashboardPanelData.layout.hiddenQueries = hidden
      .filter((i: number) => i !== index)
      .map((i: number) => (i > index ? i - 1 : i));
  };

  const resetDashboardPanelData = () => {
    Object.assign(dashboardPanelData, getDefaultDashboardPanelData(store));
    ensureAxisLabelMode();
  };

  const resetDashboardPanelDataAndAddTimeField = () => {
    resetDashboardPanelData();

    // Seed default x (histogram(_timestamp)) and y (count(_timestamp)) from the
    // shared default-fields builder so a bar chart renders on open — the same
    // fields applyDefaultPanelFields seeds on stream/builder changes.
    const currentQueryIndex = dashboardPanelData.layout.currentQueryIndex;
    dashboardPanelData.data.queries[currentQueryIndex].fields.x = [DEFAULT_SQL_X_FIELD()];
    dashboardPanelData.data.queries[currentQueryIndex].fields.y = [DEFAULT_SQL_Y_FIELD_COUNT()];
  };

  // Watch queryType and toggle off VRL functions when switching to PromQL
  watch(
    () => dashboardPanelData.data.queryType,
    (newQueryType) => {
      if (newQueryType === "promql") {
        dashboardPanelData.layout.vrlFunctionToggle = false;
      } else {
        // A formula is PromQL-only; outside PromQL it would hide the query text from the editor.
        dashboardPanelData.data.queries.forEach((query: any) => {
          if (query?.config && "formula" in query.config) delete query.config.formula;
        });
      }
    },
  );

  const selectedStreamFieldsBasedOnUserDefinedSchema = computed(() => {
    if (
      store.state.zoConfig.user_defined_schemas_enabled &&
      dashboardPanelData.meta.stream.userDefinedSchema.length > 0 &&
      dashboardPanelData.meta.stream.useUserDefinedSchemas == "user_defined_schema"
    ) {
      return dashboardPanelData.meta.stream.userDefinedSchema ?? [];
    }

    return dashboardPanelData.meta.stream.selectedStreamFields ?? [];
  });

  async function loadStreamFields(streamName: string, streamType?: string) {
    try {
      if (!streamName) return { name: streamName, schema: [], settings: {} };

      // Create a new request and store it in the cache
      return await getStream(
        streamName,
        streamType ??
          dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields
            .stream_type ??
          "logs",
        true,
      );
    } catch (e: any) {
      return { name: streamName, schema: [], settings: {} };
    }
  }

  // Track if updateGroupedFields is currently running to prevent race conditions
  let isUpdatingGroupedFields = false;
  let pendingUpdateGroupedFields = false;
  // Settles once the run in flight has written groupedFields.
  let inFlightGroupedFields: Promise<void> | null = null;
  let settleInFlightGroupedFields: (() => void) | null = null;

  // Helper function to update grouped fields
  const updateGroupedFields = async () => {
    // Resolving before groupedFields lands makes the caller's next makeAutoSQLQuery() a silent no-op.
    if (isUpdatingGroupedFields) {
      pendingUpdateGroupedFields = true;
      // The run this call joined predates its change; the queued run the join starts is the one that carries it.
      while (isUpdatingGroupedFields) await inFlightGroupedFields;
      return;
    }

    isUpdatingGroupedFields = true;
    pendingUpdateGroupedFields = false;
    // Only ever resolved, so a coalesced caller never inherits this run's rejection.
    inFlightGroupedFields = new Promise<void>((resolve) => {
      settleInFlightGroupedFields = resolve;
    });

    try {
      // For PromQL queries, collect streams from ALL queries
      if (dashboardPanelData.data.queryType === "promql") {
        const allStreams = new Set<string>();

        // Iterate through all queries to collect unique streams
        dashboardPanelData.data.queries?.forEach((query: any) => {
          if (query?.fields?.stream) {
            allStreams.add(query.fields.stream);
          }
        });

        if (allStreams.size === 0) return;

        // Fetch stream fields for all unique streams
        const groupedFields = await Promise.all(
          Array.from(allStreams).map(async (streamName) => {
            const streamData = await loadStreamFields(streamName);
            return streamData;
          }),
        );

        // Filter out any invalid entries (streams with no name)
        dashboardPanelData.meta.streamFields.groupedFields = groupedFields.filter(
          (field: any) => field?.name,
        );
      } else {
        const activeFields =
          dashboardPanelData.data.queries?.[dashboardPanelData.layout.currentQueryIndex]?.fields;
        const currentStream = activeFields?.stream;
        if (!currentStream) return;

        // Collect streams (main + joins)
        const joinsStreams = [
          { stream: currentStream, streamAlias: undefined },
          ...(dashboardPanelData.data.queries[
            dashboardPanelData.layout.currentQueryIndex
          ].joins?.filter((stream: any) => stream?.stream) ?? []),
        ];

        // Fetch stream fields
        const groupedFields = await Promise.all(
          joinsStreams.map(async (stream: any) => {
            const streamData = await loadStreamFields(
              stream?.stream,
              joinStreamTypeOf(stream, activeFields?.stream_type),
            );
            return {
              ...streamData,
              stream_alias: stream?.streamAlias,
            };
          }),
        );

        // Filter out any invalid entries (streams with no name)
        dashboardPanelData.meta.streamFields.groupedFields = groupedFields.filter(
          (field: any) => field?.name,
        );
      }
    } finally {
      isUpdatingGroupedFields = false;
      settleInFlightGroupedFields?.();
      // If there was a pending update request, run it now
      if (pendingUpdateGroupedFields) {
        updateGroupedFields();
      }
    }
  };

  const getAllSelectedStreams = () => {
    // get all streams
    // mainStream + all join streams

    return [
      {
        stream:
          dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields
            .stream,
      },
      ...((
        dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex]?.joins ?? []
      )?.map((join: any) => ({
        stream: join.stream,
        streamAlias: join.streamAlias,
        streamType: join.streamType,
      })) ?? []),
    ];
  };

  const getStreamNameFromStreamAlias = (streamAlias: string) => {
    if (!streamAlias)
      return dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields
        .stream;
    const allStreams = getAllSelectedStreams();
    return allStreams.find((field: any) => field.streamAlias == streamAlias)?.stream;
  };

  /**
   * The panel's window in the microseconds the values API expects, or null when
   * it is not usable yet.
   *
   * `meta.dateTime` starts out as `{start_time: "", end_time: ""}` and only
   * becomes Dates once the host page's date picker has run. Reading it
   * unguarded throws — `""?.toISOString()` does not short-circuit, because `""`
   * is not nullish — and so does `toISOString()` on an unparseable date. Both
   * used to land in the callers' catch and surface "Something went wrong!" for
   * a lookup the user never asked to fail.
   *
   * Every page that drives this composable stores `new Date(startTime)` with
   * `startTime` already in microseconds, so `getTime()` returns microseconds.
   * That is the same number the `new Date(d.toISOString()).getTime()` round
   * trip this replaces produced.
   */
  const getFilterValuesTimeRange = () => {
    const range: any = dashboardPanelData?.meta?.dateTime;
    const start = range?.["start_time"];
    const end = range?.["end_time"];
    if (typeof start?.getTime !== "function" || typeof end?.getTime !== "function") {
      return null;
    }
    const start_time = start.getTime();
    const end_time = end.getTime();
    if (!Number.isFinite(start_time) || !Number.isFinite(end_time)) {
      return null;
    }
    return { start_time, end_time };
  };

  const addFilteredItem = async (row: { name: string; streamAlias?: string; stream: string }) => {
    const currentQuery =
      dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex];

    // Ensure the filter array is initialized
    if (!currentQuery.fields.filter) {
      currentQuery.fields.filter = {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [],
      };
    }

    // Add the new filter item
    currentQuery.fields.filter.conditions.push({
      type: "list",
      values: [],
      column: { field: row.name, streamAlias: row.streamAlias },
      operator: null,
      value: null,
      logicalOperator: "AND",
      filterType: "condition",
    });

    // Ensure the filterValue array is initialized
    if (!dashboardPanelData.meta.filterValue) {
      dashboardPanelData.meta.filterValue = [];
    }

    // The condition is what the user asked for and is already in place; the
    // value list is a convenience. If any of the three things the request needs
    // is missing there is nothing to ask for — `_values_stream` answers 400,
    // not an empty result, to a payload with a null field, a missing stream or
    // an unset range.
    const timeRange = getFilterValuesTimeRange();
    if (!row?.name || !row?.stream || !timeRange) {
      return;
    }

    try {
      const queryReq = {
        org_identifier: store.state.selectedOrganization.identifier,
        stream_name: row.stream,
        ...timeRange,
        fields: [row.name],
        size: 100,
        type: streamTypeOfAlias(currentQuery, row.streamAlias),
        no_count: true,
      };

      await valuesWebSocket.fetchFieldValues(queryReq, dashboardPanelData, row);
    } catch (error: any) {
      const errorDetailValue =
        error.response?.data.error_detail ||
        error.response?.data.message ||
        t("dashboard.somethingWentWrong");
      const trimmedErrorMessage =
        errorDetailValue.length > 300 ? errorDetailValue.slice(0, 300) + " ..." : errorDetailValue;

      showErrorNotification(trimmedErrorMessage);
    }
  };

  const loadFilterItem = async (row: { field: string; streamAlias?: string }) => {
    // Called on every change of a filter's column, including the one the ✕
    // beside "Select Field" makes: it sets the column to `{}`, which used to
    // produce `fields: [undefined]` and, once JSON.stringify turned that into
    // `[null]`, a 400 from the server. A cleared column has nothing to look up.
    // Same for a stream alias that matches nothing — `.find(…)?.stream` is
    // undefined, and the key disappears from the payload entirely.
    const streamName = row?.streamAlias
      ? getStreamNameFromStreamAlias(row.streamAlias)
      : dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields.stream;
    const timeRange = getFilterValuesTimeRange();
    if (!row?.field || !streamName || !timeRange) {
      return;
    }

    try {
      const queryReq = {
        org_identifier: store.state.selectedOrganization.identifier,
        stream_name: streamName,
        ...timeRange,
        fields: [row.field],
        size: 100,
        type: streamTypeOfAlias(
          dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex],
          row.streamAlias,
        ),
        no_count: true,
      };

      await valuesWebSocket.fetchFieldValues(queryReq, dashboardPanelData, row);
    } catch (error: any) {
      const errorDetailValue =
        error.response?.data.error_detail ||
        error.response?.data.message ||
        t("dashboard.somethingWentWrong");
      const trimmedErrorMessage =
        errorDetailValue.length > 300 ? errorDetailValue.slice(0, 300) + " ..." : errorDetailValue;
      showErrorNotification(trimmedErrorMessage);
    }
  };

  // This function updates the x and y fields of a custom query in the dashboard panel data
  const updateXYFieldsForCustomQueryMode = () => {
    // Check if the custom query is enabled and PromQL mode is disabled
    if (
      !promqlMode.value &&
      dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].customQuery ==
        true
    ) {
      // clear joins when switching to custom query mode
      dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].joins = [];

      // first, remove all derived fields from x,y,z,latitude,longitude,weight,source,target,value
      dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields.x =
        dashboardPanelData.data.queries[
          dashboardPanelData.layout.currentQueryIndex
        ].fields?.x?.filter((it: any) => !it.isDerived);

      // remove from y axis
      dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields.y =
        dashboardPanelData.data.queries[
          dashboardPanelData.layout.currentQueryIndex
        ].fields?.y?.filter((it: any) => !it.isDerived);

      // remove from z axis
      dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields.z =
        dashboardPanelData.data.queries[
          dashboardPanelData.layout.currentQueryIndex
        ].fields?.z?.filter((it: any) => !it.isDerived);

      // remove from breakdown
      dashboardPanelData.data.queries[
        dashboardPanelData.layout.currentQueryIndex
      ].fields.breakdown = dashboardPanelData.data.queries[
        dashboardPanelData.layout.currentQueryIndex
      ].fields?.breakdown?.filter((it: any) => !it.isDerived);

      // remove from latitude
      if (
        dashboardPanelData?.data?.queries[dashboardPanelData.layout.currentQueryIndex]?.fields
          ?.latitude?.alias &&
        dashboardPanelData?.data?.queries[dashboardPanelData.layout.currentQueryIndex]?.fields
          ?.latitude?.isDerived
      ) {
        dashboardPanelData.data.queries[
          dashboardPanelData.layout.currentQueryIndex
        ].fields.latitude = null;
      }

      // remove from longitude
      if (
        dashboardPanelData?.data?.queries[dashboardPanelData.layout.currentQueryIndex]?.fields
          ?.longitude?.alias &&
        dashboardPanelData?.data?.queries[dashboardPanelData.layout.currentQueryIndex]?.fields
          ?.longitude?.isDerived
      ) {
        dashboardPanelData.data.queries[
          dashboardPanelData.layout.currentQueryIndex
        ].fields.longitude = null;
      }

      // remove from weight
      if (
        dashboardPanelData?.data?.queries[dashboardPanelData.layout.currentQueryIndex]?.fields
          ?.weight?.alias &&
        dashboardPanelData?.data?.queries[dashboardPanelData.layout.currentQueryIndex]?.fields
          ?.weight?.isDerived
      ) {
        dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields.weight =
          null;
      }

      // remove from source
      if (
        dashboardPanelData?.data?.queries[dashboardPanelData.layout.currentQueryIndex]?.fields
          ?.source?.alias &&
        dashboardPanelData?.data?.queries[dashboardPanelData.layout.currentQueryIndex]?.fields
          ?.source?.isDerived
      ) {
        dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields.source =
          null;
      }

      // remove from target
      if (
        dashboardPanelData?.data?.queries[dashboardPanelData.layout.currentQueryIndex]?.fields
          ?.target?.alias &&
        dashboardPanelData?.data?.queries[dashboardPanelData.layout.currentQueryIndex]?.fields
          ?.target?.isDerived
      ) {
        dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields.target =
          null;
      }

      // remove from value
      if (
        dashboardPanelData?.data?.queries[dashboardPanelData.layout.currentQueryIndex]?.fields
          ?.value?.alias &&
        dashboardPanelData?.data?.queries[dashboardPanelData.layout.currentQueryIndex]?.fields
          ?.value?.isDerived
      ) {
        dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields.value =
          null;
      }

      // remove from name
      if (
        dashboardPanelData?.data?.queries[dashboardPanelData.layout.currentQueryIndex]?.fields?.name
          ?.alias &&
        dashboardPanelData?.data?.queries[dashboardPanelData.layout.currentQueryIndex]?.fields?.name
          ?.isDerived
      ) {
        dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields.name =
          null;
      }

      // remove from value_for_maps
      if (
        dashboardPanelData?.data?.queries[dashboardPanelData.layout.currentQueryIndex]?.fields
          ?.value_for_maps?.alias &&
        dashboardPanelData?.data?.queries[dashboardPanelData.layout.currentQueryIndex]?.fields
          ?.value_for_maps?.isDerived
      ) {
        dashboardPanelData.data.queries[
          dashboardPanelData.layout.currentQueryIndex
        ].fields.value_for_maps = null;
      }

      // A box plot's builder SQL returns one summary column set per value; the value keeps its base alias.
      const customFieldNames = dashboardPanelData.meta.stream.customQueryFields.map(
        (it: any) => it?.name,
      );
      const mappedFieldNames =
        dashboardPanelData.data.type === "boxplot"
          ? collapseBoxplotSummaryColumns(customFieldNames)
          : customFieldNames;

      mappedFieldNames.forEach((name: string, index: number) => {
        // Determine the current field type based on the name
        let field;
        if (name === "latitude") {
          field =
            dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields
              .latitude;
        } else if (name === "longitude") {
          field =
            dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields
              .longitude;
        } else if (name === "weight") {
          field =
            dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields
              .weight;
        } else if (name === "name") {
          field =
            dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields
              .name;
        } else if (name === "value_for_maps") {
          field =
            dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields
              .value_for_maps;
        } else if (name === "source") {
          field =
            dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields
              .source;
        } else if (name === "target") {
          field =
            dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields
              .target;
        } else if (name === "value") {
          field =
            dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields
              .value;
        } else {
          // For other field types (x, y, z), determine the type and index as before
          let currentFieldType;

          if (
            index <
            dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields.x
              .length
          ) {
            currentFieldType = "x";
          } else if (
            index <
            dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields.x
              .length +
              dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields.y
                .length
          ) {
            currentFieldType = "y";
          } else if (
            index <
            dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields.x
              .length +
              dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields.y
                .length +
              dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields
                .breakdown.length
          ) {
            currentFieldType = "breakdown";
          } else {
            currentFieldType = "z";
          }

          if (currentFieldType === "x") {
            field =
              dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields.x[
                index
              ];
          } else if (currentFieldType === "y") {
            field =
              dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields.y[
                index -
                  dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex]
                    .fields.x.length
              ];
          } else if (currentFieldType === "breakdown") {
            field =
              dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields
                .breakdown[
                index -
                  dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex]
                    .fields.x.length -
                  dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex]
                    .fields.y.length
              ];
          } else {
            field =
              dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields.z[
                index -
                  dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex]
                    .fields.x.length -
                  dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex]
                    .fields.y.length
              ];
          }
          // If the current field is a y or z field, set the aggregation function to "count"
          if ((currentFieldType === "y" || currentFieldType === "z") && field && !field.isDerived) {
            field.functionName = "count";
            // take first arg
            field.args = field.args.length ? [field?.args?.[0]] : [];
          }
        }
        // A column past the builder fields has no field to take it.
        if (!field) return;

        // Update the properties of the current field
        field.alias = name; // Set the alias to the name of the custom query field
        field.column = name; // Set the column to the name of the custom query field
        field.color = null; // Reset the color to null
      });
    }
  };

  // A custom host map query names its entity and groups only in GROUP BY, and without them the map has no cells.
  const fillHostmapGroupingFromQuery = (
    queryFields: Parameters<typeof extractGroupByAliases>[1],
  ) => {
    const query = dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex];
    if (
      dashboardPanelData.data.type !== "hostmap" ||
      !query?.customQuery ||
      query.fields?.x?.length
    ) {
      return;
    }
    const timestampColumn = store.state.zoConfig.timestamp_column ?? "_timestamp";
    const skipped = new Set([
      ...(query.fields?.y ?? []).map((it: { alias?: string }) => it?.alias),
      ...queryFields
        .filter((field) => isTimeField(field, timestampColumn))
        .map((field) => field.alias),
    ]);
    const [entity, ...groups] = extractGroupByAliases(
      dashboardPanelData.meta.parsedQuery,
      queryFields,
    ).filter((name) => !skipped.has(name));
    if (!entity) return;
    addXAxisItem({ name: entity });
    if (query.fields.breakdown?.length) return;
    groups.slice(0, HOSTMAP_MAX_GROUP_LEVELS).forEach((name) => addBreakDownAxisItem({ name }));
  };

  // this updates the fields when you switch from the auto to custom
  const updateXYFieldsOnCustomQueryChange = (oldCustomQueryFields: any) => {
    // Create a copy of the old custom query fields array
    const oldArray = oldCustomQueryFields;
    // Create a deep copy of the new custom query fields array
    const newArray = JSON.parse(JSON.stringify(dashboardPanelData.meta.stream.customQueryFields));

    // Check if the length of the old and new arrays are the same
    if (oldArray.length == newArray.length) {
      // Create an array to store the indexes of changed fields
      const changedIndex: any = [];
      // Iterate through the new array
      newArray.forEach((obj: any, index: any) => {
        const { name } = obj;
        // Check if the name of the field at the same index in the old array is different
        if (oldArray[index].name != name) {
          changedIndex.push(index);
        }
      });
      // Check if there is only one changed field
      if (changedIndex.length == 1) {
        const oldName = oldArray[changedIndex[0]]?.name;

        let fieldIndex = dashboardPanelData.data.queries[
          dashboardPanelData.layout.currentQueryIndex
        ].fields.x?.findIndex((it: any) => it?.alias == oldName);
        // Check if the field is in the x fields array
        if (fieldIndex >= 0) {
          const newName = newArray[changedIndex[0]]?.name;
          const field =
            dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields.x[
              fieldIndex
            ];

          // Update the field alias and column to the new name
          field.alias = newName;
          field.column = newName;
        }
        // Check if the field is in the breakdown fields array
        fieldIndex = dashboardPanelData.data.queries[
          dashboardPanelData.layout.currentQueryIndex
        ].fields.breakdown?.findIndex((it: any) => it?.alias == oldName);
        if (fieldIndex >= 0) {
          const newName = newArray[changedIndex[0]]?.name;
          const field =
            dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields
              .breakdown[fieldIndex];

          // Update the field alias and column to the new name
          field.alias = newName;
          field.column = newName;
        }
        // Check if the field is in the y fields array
        fieldIndex = dashboardPanelData.data.queries[
          dashboardPanelData.layout.currentQueryIndex
        ].fields.y?.findIndex((it: any) => it?.alias == oldName);
        if (fieldIndex >= 0) {
          const newName = newArray[changedIndex[0]]?.name;
          const field =
            dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields.y[
              fieldIndex
            ];

          // Update the field alias and column to the new name
          field.alias = newName;
          field.column = newName;
        }
        // Check if the field is in the z fields array
        fieldIndex = dashboardPanelData.data.queries[
          dashboardPanelData.layout.currentQueryIndex
        ].fields.z?.findIndex((it: any) => it?.alias == oldName);
        if (fieldIndex >= 0) {
          const newName = newArray[changedIndex[0]]?.name;
          const field =
            dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields.z[
              fieldIndex
            ];

          // Update the field alias and column to the new name
          field.alias = newName;
          field.column = newName;
        }

        //Check if the field is in the latitude fields
        let field =
          dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields
            .latitude;

        if (field && field.alias == oldName) {
          const newName = newArray[changedIndex[0]]?.name;

          // Update the field alias and column to the new name
          field.alias = newName;
          field.column = newName;
        }

        //Check if the field is in the longitude fields array
        field =
          dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields
            .longitude;

        if (field && field.alias == oldName) {
          const newName = newArray[changedIndex[0]]?.name;

          // Update the field alias and column to the new name
          field.alias = newName;
          field.column = newName;
        }

        //Check if the field is in the weight fields array
        field =
          dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields
            .weight;

        if (field && field.alias == oldName) {
          const newName = newArray[changedIndex[0]]?.name;

          // Update the field alias and column to the new name
          field.alias = newName;
          field.column = newName;
        }

        //Check if the field is in the name fields
        field =
          dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields.name;

        if (field && field.alias == oldName) {
          const newName = newArray[changedIndex[0]]?.name;

          // Update the field alias and column to the new name
          field.alias = newName;
          field.column = newName;
        }

        //Check if the field is in the value fields
        field =
          dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields
            .value_for_maps;

        if (field && field.alias == oldName) {
          const newName = newArray[changedIndex[0]]?.name;

          // Update the field alias and column to the new name
          field.alias = newName;
          field.column = newName;
        }

        //Check if the field is in the source fields array
        field =
          dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields
            .source;

        if (field && field.alias == oldName) {
          const newName = newArray[changedIndex[0]]?.name;

          // Update the field alias and column to the new name
          field.alias = newName;
          field.column = newName;
        }

        //Check if the field is in the target fields array
        field =
          dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields
            .target;

        if (field && field.alias == oldName) {
          const newName = newArray[changedIndex[0]]?.name;

          // Update the field alias and column to the new name
          field.alias = newName;
          field.column = newName;
        }

        //Check if the field is in the value fields array
        field =
          dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields.value;

        if (field && field.alias == oldName) {
          const newName = newArray[changedIndex[0]]?.name;

          // Update the field alias and column to the new name
          field.alias = newName;
          field.column = newName;
        }
      }
    }
  };

  onBeforeMount(async () => {
    await importSqlParser();
  });

  const ensureParser = async () => {
    if (parser) return parser;
    const useSqlParser: any = await import("@/composables/useParser");
    const { sqlParser }: any = useSqlParser.default();
    parser = await sqlParser();
    return parser;
  };

  const importSqlParser = async () => {
    await ensureParser();

    // do not allow to modify custom query fields for logs page
    updateQueryValue(pageKey == "logs" ? true : false);
  };

  // based on chart type it will create auto sql query
  const makeAutoSQLQuery = async () => {
    // Bail if the current query index is transiently out of range (e.g. mid org-switch/reset).
    const activeQuery =
      dashboardPanelData.data.queries?.[dashboardPanelData.layout.currentQueryIndex];
    if (!activeQuery) return;
    // only continue if current mode is auto query generation
    if (!activeQuery?.customQuery) {
      if (!dashboardPanelData?.meta?.streamFields?.groupedFields?.length) {
        return;
      }

      // Don't generate auto query for promql query type
      if (dashboardPanelData?.data?.queryType === "promql") {
        return;
      }

      let query = "";
      if (dashboardPanelData.data.type == "alert-list") {
        query = "";
      } else if (dashboardPanelData.data.type == "geomap") {
        query = geoMapChart(dashboardPanelData);
      } else if (isFlowChart(dashboardPanelData.data.type)) {
        query = sankeyChartQuery(dashboardPanelData);
      } else if (dashboardPanelData.data.type == "maps") {
        query = mapChart(dashboardPanelData);
      } else {
        query = buildSQLChartQuery({
          queryData: dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex],
          chartType: dashboardPanelData.data.type,
          dashboardPanelData,
        });
      }
      dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].query = query;
      return query;
    }
    return;
  };
  // Heatmap y bucketing and box plot raw values shape the SQL, so every builder tab must carry them, not only the active tab.
  const regenerateOtherBuilderQueries = () => {
    if (
      !["heatmap", "boxplot"].includes(dashboardPanelData.data.type) ||
      dashboardPanelData.data.queryType === "promql"
    ) {
      return;
    }
    if (!dashboardPanelData?.meta?.streamFields?.groupedFields?.length) return;
    dashboardPanelData.data.queries.forEach((queryData: any, index: number) => {
      if (index === dashboardPanelData.layout.currentQueryIndex || queryData?.customQuery) return;
      queryData.query = buildSQLChartQuery({
        queryData,
        chartType: dashboardPanelData.data.type,
        dashboardPanelData,
      });
    });
  };
  const { checkTimestampAlias } = logsUtils();
  // Replace the existing validatePanel function with a wrapper that calls the generic function
  const validatePanelWrapper = (errors: string[], isFieldsValidationRequired: boolean = true) => {
    validatePanel(
      t,
      dashboardPanelData,
      errors,
      isFieldsValidationRequired,
      [
        ...selectedStreamFieldsBasedOnUserDefinedSchema.value,
        ...dashboardPanelData.meta.stream.vrlFunctionFieldList,
        ...dashboardPanelData.meta.stream.customQueryFields,
      ],
      pageKey,
      store,
      checkTimestampAlias,
    );
  };

  /** Columns the current custom SQL query returns; empty when unknown (not parsed yet, or `SELECT *`). */
  const currentCustomQueryColumnNames = computed((): string[] => {
    const query = dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex];
    if (dashboardPanelData.data.queryType !== "sql" || !query?.customQuery) return [];
    return getCustomQueryColumnNames(
      dashboardPanelData.meta.stream.customQueryFields,
      dashboardPanelData.data.type,
    );
  });

  /** Why a mapped field of the current query is invalid in custom SQL mode, or "" when its column exists. */
  const getCustomQueryColumnError = (field: any): I18nText =>
    isCustomQueryColumnMissing(field, currentCustomQueryColumnNames.value)
      ? t("dashboard.utils.customQueryColumnMissing", { column: field.alias })
      : raw("");

  /** Same as getCustomQueryColumnError, for the single-field slot `key` (e.g. "latitude", "source"). */
  const getCustomQueryFieldErrorByKey = (key: string): I18nText =>
    getCustomQueryColumnError(
      dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex]?.fields?.[key],
    );

  const validateQuery = (query: any, variables: any) => {
    // Helper to test one replacement (string or number)
    const testReplacement = (q: any, varName: any, replacement: any) => {
      const regex = new RegExp(`\\$(?:{${varName}}|${varName})(?!\\w)`, "g");
      return q.replace(regex, replacement);
    };

    // Recursive validation function
    const validateRecursive: any = (currentQuery: any, remainingVars: any) => {
      if (!remainingVars.length) {
        try {
          // Try parsing the current query
          parser.astify(currentQuery);
          return currentQuery; // Return valid query
        } catch (error) {
          return null; // Invalid query
        }
      }

      // Process next variable
      const [varName, ...restVars] = remainingVars;

      // Try as string
      const stringQuery = testReplacement(currentQuery, varName, "VARIABLE_PLACEHOLDER");
      const resultAsString: any = validateRecursive(stringQuery, restVars);
      if (resultAsString) return resultAsString; // Found valid query

      // Try as number
      const numericQuery = testReplacement(currentQuery, varName, "10");
      const resultAsNumber = validateRecursive(numericQuery, restVars);
      if (resultAsNumber) return resultAsNumber; // Found valid query

      // If neither works, return null
      throw new Error("Invalid query");
    };

    return validateRecursive(query, variables);
  };

  // Extract variables from the query (supports $var, ${var}, and {{var}} syntax, with optional spaces)
  const extractVariables = (query: any) => {
    const regex = /(?:\$(\w+|\{\s*\w+\s*\}))|(?:\{\{\s*(\w+)\s*(?::\s*[a-zA-Z]+\s*)?\}\})/g;
    const names: string[] = [];
    let match: RegExpExecArray | null;
    while ((match = regex.exec(query)) !== null) {
      const varName = match[1] || match[2];
      names.push(varName.replace(/^\{|\}$/g, "").trim());
    }
    return [...new Set(names)];
  };

  // now check if the correct stream is selected
  function isDummyStreamName(tableName: any) {
    return tableName?.includes("VARIABLE_PLACEHOLDER");
  }

  // This function parses the custom query and generates the errors and custom fields
  const updateQueryValue = async (shouldSkipCustomQueryFields: boolean = false) => {
    // store the query in the dashboard panel data
    // dashboardPanelData.meta.editorValue = value;
    // dashboardPanelData.data.query = value;

    // Current query can be transiently absent (org-switch / panel reset).
    const activeQuery =
      dashboardPanelData.data.queries?.[dashboardPanelData.layout.currentQueryIndex];
    if (!activeQuery) return;

    if (
      activeQuery.customQuery &&
      dashboardPanelData.data.queryType != "promql" &&
      activeQuery.query
    ) {
      // empty the errors
      dashboardPanelData.meta.errors.queryErrors = [];

      // Get the parsed query
      try {
        let currentQuery =
          dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].query;

        // replace variables with dummy values to verify query is correct or not
        // Handle both ${var:format} and {{var:format}} syntaxes (with optional spaces)
        currentQuery = currentQuery.replaceAll(
          /(?:\$\{\s*[a-zA-Z0-9_-]+\s*:\s*csv\s*\})|(?:\{\{\s*[a-zA-Z0-9_-]+\s*:\s*csv\s*\}\})/g,
          "1,2",
        );
        currentQuery = currentQuery.replaceAll(
          /(?:\$\{\s*[a-zA-Z0-9_-]+\s*:\s*singlequote\s*\})|(?:\{\{\s*[a-zA-Z0-9_-]+\s*:\s*singlequote\s*\}\})/g,
          "'1','2'",
        );
        currentQuery = currentQuery.replaceAll(
          /(?:\$\{\s*[a-zA-Z0-9_-]+\s*:\s*doublequote\s*\})|(?:\{\{\s*[a-zA-Z0-9_-]+\s*:\s*doublequote\s*\}\})/g,
          '"1","2"',
        );
        currentQuery = currentQuery.replaceAll(
          /(?:\$\{\s*[a-zA-Z0-9_-]+\s*:\s*pipe\s*\})|(?:\{\{\s*[a-zA-Z0-9_-]+\s*:\s*pipe\s*\}\})/g,
          "1|2",
        );

        // astify() is exponential in paren nesting depth — skip parsing a
        // pathologically nested query rather than freeze the tab for seconds.
        // The query still runs fine server-side; only these client-side
        // custom-fields/errors go unpopulated.
        if (maxParenDepth(currentQuery) > SQL_PARSE_MAX_DEPTH) {
          dashboardPanelData.meta.parsedQuery = null;
          return;
        }

        const variables = extractVariables(currentQuery); // Extract all unique variables
        const validatedQuery = validateQuery(currentQuery, variables);

        if (validatedQuery) {
          dashboardPanelData.meta.parsedQuery = parser.astify(validatedQuery);
        } else {
          dashboardPanelData.meta.parsedQuery = null;
        }
      } catch (e) {
        // exit if not able to parse query
        return null;
      }
      if (!dashboardPanelData.meta.parsedQuery) {
        return;
      }

      // We have the parsed query, now get the columns and tables
      // get the columns first
      if (
        Array.isArray(dashboardPanelData.meta.parsedQuery?.columns) &&
        dashboardPanelData.meta.parsedQuery?.columns?.length > 0 &&
        !shouldSkipCustomQueryFields
      ) {
        const oldCustomQueryFields = JSON.parse(
          JSON.stringify(dashboardPanelData.meta.stream.customQueryFields),
        );
        const newCustomQueryFields: any[] = [];

        const fields = extractFields(
          dashboardPanelData.meta.parsedQuery,
          store.state.zoConfig.timestamp_column ?? "_timestamp",
        );

        if (Array.isArray(fields)) {
          fields.forEach((field: any) => {
            const fieldAlias = field.alias ?? field.column;
            if (!newCustomQueryFields.find((it: any) => it.name == fieldAlias)) {
              newCustomQueryFields.push({
                name: fieldAlias,
                type: "",
              });
            }
          });
        }

        syncCustomQueryFields(newCustomQueryFields);

        // update the existing x and y axis fields
        updateXYFieldsOnCustomQueryChange(oldCustomQueryFields);
        if (Array.isArray(fields)) fillHostmapGroupingFromQuery(fields);
      } else if (!shouldSkipCustomQueryFields) {
        dashboardPanelData.meta.errors.queryErrors.push(t("dashboard.invalidColumns"));
      }

      const currentQuery =
        dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex];

      const tableName = await getStreamNameFromQuery(currentQuery?.query ?? "");

      if (tableName) {
        const streamFound = dashboardPanelData.meta.stream.streamResults.find(
          (it: any) => it.name == tableName,
        );

        if (streamFound) {
          if (currentQuery.fields.stream != streamFound.name) {
            currentQuery.fields.stream = streamFound.name;
          }
        } else if (isDummyStreamName(tableName)) {
          // nothing to do as the stream is dummy
        }
      }
    }
    return;
  };

  // Get or initialize per-query field cache in meta (never in data)
  const getQueryFields = (queryIndex: number) => {
    if (!dashboardPanelData.meta.queryFields[queryIndex]) {
      dashboardPanelData.meta.queryFields[queryIndex] = {
        customQueryFields: [],
        vrlFunctionFieldList: [],
      };
    }
    return dashboardPanelData.meta.queryFields[queryIndex];
  };

  // Write customQueryFields to both per-query cache and shared meta view
  const syncCustomQueryFields = (fields: any[]) => {
    const currentIdx = dashboardPanelData.layout.currentQueryIndex;
    getQueryFields(currentIdx).customQueryFields = fields;
    dashboardPanelData.meta.stream.customQueryFields = fields;
  };

  // On tab switch, restore the incoming query's cached fields to shared meta.
  // If the incoming query is custom + has SQL but no cached fields yet (e.g. first
  // load of a saved panel), trigger SQL parsing to populate the cache.
  watch(
    () => dashboardPanelData.layout.currentQueryIndex,
    async (newIdx) => {
      const qf = getQueryFields(newIdx);
      dashboardPanelData.meta.stream.customQueryFields = qf.customQueryFields;
      dashboardPanelData.meta.stream.vrlFunctionFieldList = qf.vrlFunctionFieldList;

      // Parse SQL for custom queries that haven't been parsed yet
      const incomingQuery = dashboardPanelData.data.queries[newIdx];
      if (
        incomingQuery?.customQuery &&
        incomingQuery?.query &&
        dashboardPanelData.data.queryType == "sql" &&
        qf.customQueryFields.length === 0
      ) {
        await ensureParser();
        if (parser) await updateQueryValue(pageKey == "logs" ? true : false);
      }
    },
  );

  watch(
    () => [
      dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex]?.query,
      dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex]?.customQuery, // Only watch for custom query mode changes
      selectedStreamFieldsBasedOnUserDefinedSchema.value,
      dashboardPanelData.layout.currentQueryIndex,
    ],
    async (newVal, oldVal) => {
      // Skip if this firing is from a tab switch — the tab switch watcher handles it
      const currentIdx = newVal[3] as number;
      const prevIdx = oldVal[3] as number;
      if (currentIdx !== prevIdx) return;

      // Check if customQuery mode has changed
      const customQueryChanged = newVal[1] !== oldVal[1];

      // Only continue if the current mode is "show custom query"
      if (
        dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex]?.customQuery &&
        dashboardPanelData.data.queryType == "sql"
      ) {
        // Call the updateQueryValue function
        // will skip custom query fields extraction for logs page
        await ensureParser();
        if (parser) await updateQueryValue(pageKey == "logs" ? true : false);
      } else if (customQueryChanged) {
        // Only clear lists when switching modes within the same query
        syncCustomQueryFields([]);
        dashboardPanelData.meta.stream.vrlFunctionFieldList = [];
        getQueryFields(dashboardPanelData.layout.currentQueryIndex).vrlFunctionFieldList = [];
      }
    },
    { deep: true },
  );

  const currentXLabel = computed(() => {
    if (dashboardPanelData.data.type == "table") {
      return isPivotMode.value ? t("panel.rowFields") : t("panel.firstColumn");
    }
    return dashboardPanelData.data.type == "h-bar" ? t("panel.yAxisShort") : t("panel.xAxisShort");
  });

  const currentYLabel = computed(() => {
    if (dashboardPanelData.data.type == "table") {
      return isPivotMode.value ? t("panel.valueFields") : t("panel.otherColumn");
    }
    return dashboardPanelData.data.type == "h-bar" ? t("panel.xAxisShort") : t("panel.yAxisShort");
  });

  // Function to get result schema
  const getResultSchema = async (
    query: string,
    abortSignal?: AbortSignal,
    _startISOTimestamp?: number,
    _endISOTimestamp?: number,
  ): Promise<{
    group_by: string[];
    projections: string[];
    timeseries_field: string | null;
  }> => {
    // get extracted fields from the query
    const schemaRes = await queryService.result_schema(
      {
        org_identifier: store.state.selectedOrganization.identifier,
        query: {
          query: {
            sql: store.state.zoConfig.sql_base64_enabled ? b64EncodeUnicode(query) : query,
            query_fn: null,
            start_time: (Date.now() - 3600000) * 1000,
            end_time: Date.now() * 1000,
            size: -1,
            histogram_interval: undefined,
            streaming_output: false,
            streaming_id: null,
          },
          ...(store.state.zoConfig.sql_base64_enabled ? { encoding: "base64" } : {}),
        },
        page_type: "dashboards",
        is_streaming: isStreamingEnabled(store.state),
      },
      "dashboards",
    );

    // if abort signal is received, throw an error
    if (abortSignal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    return schemaRes.data;
  };

  // Function to determine chart type based on extracted fields
  const determineChartType = (extractedFields: {
    group_by: string[];
    projections: string[];
    timeseries_field: string | null;
  }): string => {
    // If VRL functions are present, always default to table chart
    if (dashboardPanelData.meta.stream.vrlFunctionFieldList.length > 0) {
      return "table";
    }

    if (extractedFields.timeseries_field && extractedFields.group_by.length <= 2) {
      return "line";
    } else {
      return "table";
    }
  };

  // Function to convert result schema to x, y, breakdown fields
  const convertSchemaToFields = (
    extractedFields: {
      group_by: string[];
      projections: string[];
      timeseries_field: string | null;
    },
    chartType: string,
  ): {
    x: string[];
    y: string[];
    breakdown: string[];
  } => {
    // For table charts, add all projections to x-axis since tables display all fields as columns
    if (chartType === "table") {
      return {
        x: [...extractedFields.projections],
        y: [],
        breakdown: [],
      };
    }

    // For non-table charts, use the original logic
    // remove group by and timeseries field from projections, while using it on y axis
    const yAxisFields = extractedFields.projections.filter(
      (field) =>
        !extractedFields.group_by.includes(field) && field !== extractedFields.timeseries_field,
    );

    const fields = {
      x: [] as string[],
      y: yAxisFields,
      breakdown: [] as string[],
    };

    // add timestamp as x axis
    if (extractedFields.timeseries_field) {
      fields.x.push(extractedFields.timeseries_field);
    }

    extractedFields.group_by.forEach((field: any) => {
      if (field != extractedFields.timeseries_field) {
        // if x axis is empty then first add group by as x axis
        if (fields.x.length == 0) {
          fields.x.push(field);
        } else {
          fields.breakdown.push(field);
        }
      }
    });

    return fields;
  };

  // For visualization, we need to set the custom query fields
  const setCustomQueryFields = async (
    extractedFieldsParam?: {
      group_by: string[];
      projections: string[];
      timeseries_field: string | null;
    },
    autoSelectChartType: boolean = true,
    abortSignal?: AbortSignal,
  ) => {
    resetFields();

    // Helper function to process extracted fields and populate axes
    const processExtractedFields = (
      extractedFields: {
        group_by: string[];
        projections: string[];
        timeseries_field: string | null;
      },
      autoSelectChartType: boolean = true,
    ) => {
      // build and sync custom query fields from projections
      const newFields = extractedFields.projections.map((field: any) => ({
        name: field,
        type: "",
      }));
      syncCustomQueryFields(newFields);

      // Determine chart type
      const chartType = autoSelectChartType
        ? determineChartType(extractedFields)
        : dashboardPanelData.data.type;
      dashboardPanelData.data.type = chartType;

      // Convert schema to fields
      const fields = convertSchemaToFields(extractedFields, chartType);

      // Set fields using existing validation function
      setFieldsBasedOnChartTypeValidation(fields, chartType);
    };

    // If extractedFieldsParam is provided, use it directly to avoid duplicate API call
    if (extractedFieldsParam) {
      processExtractedFields(extractedFieldsParam, autoSelectChartType);
      return;
    }

    const timestamps = dashboardPanelData.meta.dateTime;
    let startISOTimestamp: any;
    let endISOTimestamp: any;
    if (
      timestamps?.start_time &&
      timestamps?.end_time &&
      timestamps.start_time != "Invalid Date" &&
      timestamps.end_time != "Invalid Date"
    ) {
      startISOTimestamp = new Date(timestamps.start_time.toISOString()).getTime();
      endISOTimestamp = new Date(timestamps.end_time.toISOString()).getTime();
    } else {
      return;
    }

    const currentQuery =
      dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].query;

    const extractedFields = await getResultSchema(
      currentQuery,
      abortSignal,
      startISOTimestamp,
      endISOTimestamp,
    );
    processExtractedFields(extractedFields, autoSelectChartType);
  };

  // Columns a metrics stream carries that are not labels. `value` is the
  // sample, `_timestamp` the clock, `__hash__` internal, and `__name__` the
  // metric itself.
  const NON_LABEL_COLUMNS = new Set(["value", "_timestamp", "__hash__", "__name__"]);

  /**
   * The labels a metric has, for the builder's label picker.
   *
   * From the stream SCHEMA, not from every series. A metrics stream is named
   * for its metric, so its columns ARE its labels — and the schema is metadata:
   * measured at 1699 bytes and 4ms against 11778 bytes and 49ms for the series
   * call, which also grows with series count where this does not.
   */
  const fetchPromQLLabels = async (metric: string) => {
    if (!metric || !dashboardPanelData.meta.promql) return;

    dashboardPanelData.meta.promql.loadingLabels = true;
    try {
      const response: any = await queryClient.fetchQuery(
        streamSchemaQuery(store.state.selectedOrganization.identifier, metric, "metrics"),
      );
      const columns = response?.schema ?? response?.uds_schema ?? [];
      dashboardPanelData.meta.promql.availableLabels = columns
        .map((column: any) => column?.name)
        .filter((name: string) => name && !NON_LABEL_COLUMNS.has(name))
        .sort();
    } catch (error) {
      dashboardPanelData.meta.promql.availableLabels = [];
    } finally {
      dashboardPanelData.meta.promql.loadingLabels = false;
    }
  };

  /**
   * The values of ONE label, fetched when a user actually filters on it.
   *
   * Deliberately not a bulk request. Asking `_values` for all eighteen labels
   * of a metric at once measured 330ms — seven times the series call it
   * replaces — because it runs one distinct-value aggregation per field. Asking
   * for the one label in front of the user is ~20ms, and most labels are never
   * asked for at all.
   *
   * Reads the same cache the query editor's completion fills, under the same
   * key, so a label completed there is already warm here and the reverse.
   */
  const fetchPromQLLabelValues = async (metric: string, label: string) => {
    if (!metric || !label || !dashboardPanelData.meta.promql) return;
    if (dashboardPanelData.meta.promql.labelValuesMap?.has(label)) return;

    const ctx = {
      org: store.state.selectedOrganization.identifier,
      streamType: "metrics",
      streamName: metric,
    };

    try {
      let values = await getFieldValuesForSuggestion(ctx, label);
      if (!values.length) values = await requestFieldValues(ctx, label);

      // Replaced rather than mutated: the map is read through a computed, and
      // Map mutations do not trigger one.
      const next = new Map(dashboardPanelData.meta.promql.labelValuesMap ?? []);
      next.set(label, values);
      dashboardPanelData.meta.promql.labelValuesMap = next;
    } catch (error) {
      // A failed lookup leaves the labels that already resolved alone.
    }
  };

  return {
    dashboardPanelData,
    resetDashboardPanelData,
    resetDashboardPanelDataAndAddTimeField,
    updateArrayAlias,
    addXAxisItem,
    addYAxisItem,
    addZAxisItem,
    addBreakDownAxisItem,
    addLatitude,
    addLongitude,
    addWeight,
    addMapName,
    addMapValue,
    addSource,
    addTarget,
    addValue,
    removeXAxisItemByIndex,
    removeYAxisItemByIndex,
    removeZAxisItemByIndex,
    removeBreakdownItemByIndex,
    removeFilterItem,
    removeLatitude,
    removeLongitude,
    removeWeight,
    removeMapName,
    removeMapValue,
    removeSource,
    removeTarget,
    removeValue,
    addFilteredItem,
    loadFilterItem,
    getFilterValuesTimeRange,
    removeXYFilters,
    updateXYFieldsForCustomQueryMode,
    updateXYFieldsOnCustomQueryChange,
    isAddXAxisNotAllowed,
    isAddBreakdownNotAllowed,
    isAddYAxisNotAllowed,
    isAddZAxisNotAllowed,
    unsupportedAxes,
    promqlMode,
    isPivotMode,
    addQuery,
    removeQuery,
    resetAggregationFunction,
    cleanupDraggingFields,
    getDefaultQueries,
    validatePanel: validatePanelWrapper,
    getCustomQueryColumnError,
    getCustomQueryFieldErrorByKey,
    makeAutoSQLQuery,
    regenerateOtherBuilderQueries,
    currentXLabel,
    currentYLabel,
    generateLabelFromName,
    selectedStreamFieldsBasedOnUserDefinedSchema,
    updateGroupedFields,
    getAllSelectedStreams,
    setCustomQueryFields,
    getResultSchema,
    determineChartType,
    convertSchemaToFields,
    setFieldsBasedOnChartTypeValidation,
    getDefaultDashboardPanelData,
    getStreamNameFromStreamAlias,
    fetchPromQLLabels,
    fetchPromQLLabelValues,
  };
};
export default useDashboardPanelData;
