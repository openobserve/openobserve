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

import { ref, computed, watch, nextTick, onBeforeMount, onUnmounted } from "vue";
import { toZonedTime } from "date-fns-tz";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import { useLicenseLocks } from "@/composables/useFeatureLock";
import { streamTypeFeature } from "@/utils/featureGate";
import { getAllDashboardsByFolderId, getDashboard, getFoldersList } from "@/utils/commons";
import { b64EncodeUnicode } from "@/utils/zincutils";
import { escapeSqlLiteral } from "@/utils/queryUtils";
import { getUTCTimestampFromZonedTimestamp } from "@/utils/dashboard/dateTimeUtils";
import { getFieldLabel } from "@/utils/dashboard/fieldLabel";
import {
  formatDateVariable,
  normalizeVariableSyntax,
  replaceSqlVariablePlaceholders,
  replaceVariablePlaceholders,
  type VariablePlaceholder,
} from "@/utils/dashboard/variables/variablesUtils";
import searchService from "@/services/search";
import { isCrossLinkingEnabledForStream, supportsResultSchema } from "@/utils/crossLinking";
import useStreams from "@/composables/useStreams";
import { getEnrichmentTableRange } from "@/utils/dashboard/streamLifetime";
import { isSafeNavigableUrl } from "@/utils/safeUrl";
import { extractFields } from "@/utils/query/sqlUtils";
import {
  maxParenDepth,
  SQL_PARSE_MAX_DEPTH,
  stripWherePredicate,
  topLevelWherePredicate,
} from "@/utils/query/sqlComplexity";
import { isExemplarSeriesId } from "@/utils/dashboard/exemplars/applyExemplarSeries";
import {
  stateTimelineDrilldownSeries,
  stateTimelineSourceRecord,
} from "@/utils/dashboard/convertStateTimelineData";
import { isFlowChart, isRowTimeline } from "@/utils/dashboard/chartTypeGroups";
import {
  NULL_BREAKDOWN_VALUE,
  OTHERS_BREAKDOWN_VALUE,
  categoryAxisLabel,
} from "@/utils/dashboard/sqlProcessData";
import { boxplotDrilldownSeries, boxplotDrilldownTime } from "@/utils/dashboard/convertBoxplotData";
import { barGaugeDrilldownSeries } from "@/utils/dashboard/convertBarGaugeData";
import { hostmapDrilldownSeries, hostmapEntityColumn } from "@/utils/dashboard/convertHostmapData";
import {
  heatmapYBucketCondition,
  heatmapYBucketing,
  isPlainYField,
} from "@/utils/dashboard/heatmapYAxis";
import { quoteSqlIdentifierIfNeeded } from "@/utils/query/sqlIdentifiers";
import {
  fieldPredicate,
  filtersSummary,
  filtersWhere,
  correlationConfigured,
  isHorizontalBarChart,
  funnelStageQuery,
  isPathChart,
  isTimeXField,
  logsAvailability,
  metricsAvailability,
  pointFamily,
  pointGroupScope,
  promqlMetricName,
  promqlPointWindow,
  sliceBounds,
  tracesAvailability,
  treeOpensPointMenu,
  type FieldFilter,
  type PointClick,
  type PointExplore,
  type PointExploreItem,
  type PointFamily,
  type PointTarget,
} from "@/utils/dashboard/chartPointExplore";
import type {
  CorrelationResult,
  TelemetryContext,
  TelemetryType,
} from "@/utils/telemetryCorrelation";
import type { RelatedTelemetryOptions } from "@/composables/useServiceCorrelation";
import type { CorrelationResponse, FieldAlias } from "@/services/service_streams";
import { placeNoteText, placeScope } from "@/plugins/correlation/correlationHeader";
import config from "@/aws-exports";

// A click on these lands on a named item (slice, bar, tile), not on a named series.
const NAMED_ITEM_TYPES = ["pie", "donut", "bar-gauge", "treemap", "sunburst", "funnel"];

interface NamedItemParams {
  name?: string;
  data?: { rawName?: string | null; path?: string[]; rawPath?: (string | null)[] };
}

interface QuerySource {
  run: number;
  panelQuery: number;
}

interface SeriesQueryRef {
  originalSeriesName?: string;
  _queryIndex?: number;
  _panelQueryIndex?: number;
}

interface BreakdownField {
  alias?: string;
  isDerived?: boolean;
}

interface SqlColumnRef {
  type?: string;
  table?: string | null;
  column?: string | { expr?: { value?: string } };
}

interface SqlSelectColumn {
  as?: string | null;
  expr?: SqlColumnRef;
}

export function usePanelDrilldown({
  panelSchema,
  variablesData,
  selectedTimeObj,
  metadata,
  data,
  panelData,
  resultMetaData,
  store,
  route,
  router,
  emit,
  allowAnnotationsAdd,
  isAddAnnotationMode,
  editAnnotation,
  handleAddAnnotation,
  chartPanelRef,
  drilldownPopUpRef,
  annotationPopupRef,
  selectedAnnotationData,
  isCursorOverPanel,
  showErrorNotification,
  t,
  onExemplarClick,
  hideChartTooltip,
  findRelatedTelemetry,
  semanticGroups,
  allowPointExplore,
  sqlResultIndex,
}: {
  panelSchema: any;
  variablesData: any;
  selectedTimeObj: any;
  metadata: any;
  data: any;
  panelData: any;
  filteredData: any;
  resultMetaData: any;
  store: any;
  route: any;
  router: any;
  emit: any;
  allowAnnotationsAdd: any;
  isAddAnnotationMode: any;
  editAnnotation: any;
  handleAddAnnotation: any;
  chartPanelRef: any;
  drilldownPopUpRef: any;
  annotationPopupRef: any;
  selectedAnnotationData: any;
  isCursorOverPanel: any;
  showErrorNotification: any;
  t: TranslateFn;
  onExemplarClick?: (params: any) => void | Promise<void>;
  hideChartTooltip?: () => void;
  findRelatedTelemetry?: (
    context: TelemetryContext,
    sourceType: TelemetryType,
    timeWindowMinutes: number,
    currentStream: string,
    window?: { start: number; end: number },
    options?: RelatedTelemetryOptions,
  ) => Promise<CorrelationResult | null>;
  /** Names the kind of place in the note of an answer that fits several. */
  semanticGroups?: { value: FieldAlias[] };
  allowPointExplore?: { value: boolean };
  /** Maps a SQL series' drawn position to its executed result, which hidden queries still occupy. */
  sqlResultIndex?: (position: number) => number | undefined;
}) {
  // Cross-linking: store cross-links from result_schema response
  const { getStream } = useStreams(t);
  const crossLinksData: any = ref({ stream_links: [], org_links: [] });

  // Panel query's WHERE, parsed by the backend (result_schema); "" falls back to client extraction.
  const panelBaseWhere = ref("");

  // Per-stream WHERE for join panels ({stream -> scoped WHERE}), parsed by the backend.
  const panelWhereByStream = ref<Record<string, string>>({});

  const drilldownArray: any = ref([]);
  const drilldownMenuOpen = ref(false);

  const licenseLocks = useLicenseLocks();

  /** Why a drilldown item cannot open: its in-app logs, metrics or traces target is not licensed. */
  const drilldownLockedReason = (item: any): I18nText | null => {
    let feature: string | null = null;
    if (item?._isCrossLink) {
      feature = inAppSignalFeature(item?.data?._rawUrl);
    } else if (item?.type === "logs") {
      feature = streamTypeFeature(panelSchema.value?.queries?.[0]?.fields?.stream_type);
    } else if (item?.type === "byUrl") {
      feature = inAppSignalFeature(item?.data?.url);
    }
    return feature && licenseLocks.isLocked(feature) ? licenseLocks.lockedReason(feature) : null;
  };

  // need to save click event params, to open drilldown
  let drilldownParams: any = [];

  let parser: any;

  const importSqlParser = async () => {
    const useSqlParser: any = await import("@/composables/useParser");
    const { sqlParser }: any = useSqlParser.default();
    parser = await sqlParser();
  };

  onBeforeMount(async () => {
    await importSqlParser();
  });

  onUnmounted(() => {
    parser = null;
  });

  // get interval from resultMetaData if it exists
  const interval = computed(() => resultMetaData?.value?.[0]?.[0]?.histogram_interval);

  // get interval in micro seconds
  const intervalMicro = computed(() => interval.value * 1000 * 1000);

  watch(
    () => resultMetaData.value,
    (newVal) => {
      emit("result-metadata-update", newVal);
    },
    { deep: true },
  );

  // drilldown
  const replacePlaceholders = (
    str: any,
    obj: any,
    missing?: string[],
    encodeValue?: (key: string, value: unknown, offset: number, source: string) => unknown,
  ) => {
    str = normalizeVariableSyntax(str);
    // if the str is same as the key, return it's value(it can be an string or array).
    for (const key in obj) {
      // ${varName} == str or {{varName}} == str
      if (`$\{${key}}` === str || `{{${key}}}` === str) {
        return encodeValue ? encodeValue(key, obj[key], 0, str) : obj[key];
      }
    }

    // Replace both {{key}} and ${key} patterns
    return str.replace(
      /(?:\{\{([^}]+)\}\})|(?:\$\{([^}]+)\})/g,
      function (_: any, mustacheKey: any, dollarKey: any, offset: number, source: string) {
        const key = (mustacheKey || dollarKey).trim();
        // Split the key into parts by either a dot or a ["xyz"] pattern and filter out empty strings
        let parts = key.split(/\.|\["(.*?)"\]/).filter(Boolean);

        let value = obj;
        for (let part of parts) {
          if (value && part in value) {
            value = value[part];
          } else {
            missing?.push(key);
            return mustacheKey ? "{{" + key + "}}" : "${" + key + "}";
          }
        }
        if (value === undefined) {
          missing?.push(key);
          return value;
        }
        return encodeValue ? encodeValue(key, value, offset, source) : value;
      },
    );
  };

  // Encodes values placed in a URL's path, query, or fragment while leaving scheme/host variables raw.
  const replaceUrlPlaceholders = (
    template: string,
    obj: Record<string, unknown>,
    preEncodedKeys?: ReadonlySet<string>,
  ): string => {
    const normalized = normalizeVariableSyntax(template);
    const schemeEnd = normalized.indexOf("://");
    const searchFrom = schemeEnd >= 0 ? schemeEnd + 3 : 0;
    const rel = normalized.slice(searchFrom).search(/[/?#]/);
    const encodeFrom = rel >= 0 ? searchFrom + rel : normalized.length;
    return replacePlaceholders(normalized, obj, undefined, (key, value, offset) =>
      offset >= encodeFrom && !preEncodedKeys?.has(key) ? encodeURIComponent(String(value)) : value,
    );
  };

  // A placeholder with no value for this click must not become the text the target dashboard filters on.
  const resolvesToValue = (template: string | undefined, variables: Record<string, unknown>) => {
    if (!template?.trim()) return false;
    const missing: string[] = [];
    const value = replacePlaceholders(template, variables, missing);
    return !missing.length && value !== undefined;
  };

  const replaceDrilldownToLogs = (str: any, obj: any) => {
    str = normalizeVariableSyntax(str);
    // If str is exactly equal to a key, return its value directly
    for (const key in obj) {
      if (`$\{${key}}` === str || `{{${key}}}` === str) {
        let value = obj[key];

        // Ensure string values are wrapped in quotes
        return typeof value === "string" ? `'${escapeSqlLiteral(value)}'` : value;
      }
    }

    // Replace both {{key}} and ${key} patterns
    return str.replace(
      /(?:\{\{([^}]+)\}\})|(?:\$\{([^}]+)\})/g,
      function (_: any, mustacheKey: any, dollarKey: any) {
        const key = (mustacheKey || dollarKey).trim();
        // Split the key into parts by either a dot or a ["xyz"] pattern and filter out empty strings
        let parts = key.split(/\.|\["(.*?)"\]/).filter(Boolean);

        let value = obj;
        for (let part of parts) {
          if (value && part in value) {
            value = value[part];
          } else {
            return mustacheKey ? "{{" + key + "}}" : "${" + key + "}"; // Keep the placeholder if the key is not found
          }
        }

        // Ensure string values are wrapped in quotes
        return typeof value === "string" ? `'${escapeSqlLiteral(value)}'` : value;
      },
    );
  };

  // A heatmap's value[0] is a column index, so its time range is that column's bounds on the heatmap time axis.
  const heatmapColumnRange = (params: any) => {
    const column = panelData?.value?.extras?.heatmapTimeAxis?.columns?.[params?.value?.[0]];
    if (!column) return null;
    const startTime = getUTCTimestampFromZonedTimestamp(column.start, store.state.timezone);
    const endTime = getUTCTimestampFromZonedTimestamp(column.end, store.state.timezone);
    return startTime && endTime ? { startTime, endTime } : null;
  };

  const isCustomSqlHeatmap = (params: any): boolean =>
    panelSchema.value.queryType !== "promql" &&
    !!panelSchema.value.queries?.[sqlSeriesOrigin(params)?.panelQueryIndex ?? 0]?.customQuery;

  // A heatmap cell's value is [column index, row index, z]; its labels live on the axes of the grid its series is drawn in, its raw row values in extras.
  const heatmapCellValues = (params: any): { column: any; row: any } => {
    const options = panelData?.value?.options;
    const series = options?.series?.[params?.seriesIndex];
    const axisOf = (axes: any, index: number) => (Array.isArray(axes) ? axes[index] : axes);
    const [column, row] = Array.isArray(params?.value) ? params.value : [];
    const yAxisIndex = series?.yAxisIndex ?? 0;
    const rawRow = panelData?.value?.extras?.heatmapRowValues?.[yAxisIndex]?.[row];
    // A time column is its start in epoch ms, because a formatted time has a space a URL cannot carry.
    // Custom SQL columns only sometimes have such times, so they always keep their label.
    const columnRange = isCustomSqlHeatmap(params) ? null : heatmapColumnRange(params);
    return {
      column: columnRange
        ? columnRange.startTime / 1000
        : (axisOf(options?.xAxis, series?.xAxisIndex ?? 0)?.data?.[column] ?? params?.name),
      row: rawRow !== undefined ? rawRow : axisOf(options?.yAxis, yAxisIndex)?.data?.[row],
    };
  };

  // A query-numbered series answers to the name its drilldowns were saved against.
  const clickedMatchName = (params: any) => {
    const index = params?.seriesIndex;
    const series = index !== undefined ? panelData.value?.options?.series?.[index] : undefined;
    return series?._matchName ?? params?.seriesName;
  };

  const seriesDrilldownVariables = (params: any) => {
    const value = Array.isArray(params?.value)
      ? params.value[params.value.length - 1]
      : params?.value;
    if (panelSchema.value.type === "heatmap") {
      const { column, row } = heatmapCellValues(params);
      return { __name: row ?? params?.name, __value: value, __axisValue: column };
    }
    if (panelSchema.value.type === "boxplot") {
      return boxplotDrilldownSeries(panelData?.value?.options, params);
    }
    if (panelSchema.value.type === "bar-gauge") return barGaugeDrilldownSeries(params);
    return {
      __name: NAMED_ITEM_TYPES.includes(panelSchema.value.type)
        ? drilldownItemName(params)
        : clickedMatchName(params),
      __value: value,
      __axisValue: params?.value?.[0] ?? drilldownItemName(params),
      // Tiles of the same name sit under different parents, so the path tells them apart.
      ...(panelSchema.value.type === "treemap"
        ? { __path: treemapPathSegments(params).join("/") }
        : {}),
    };
  };

  // An item shown as "(empty)" or "(null)" stands in for a blank group; drilldowns filter on the blank.
  const drilldownItemName = (params: NamedItemParams | undefined) =>
    params?.data?.rawName !== undefined ? (params.data.rawName ?? "") : params?.name;

  const treemapPathSegments = (params: NamedItemParams | undefined): string[] =>
    (params?.data?.rawPath ?? params?.data?.path ?? []).map((segment) => segment ?? "");

  // get offset from parent
  function getOffsetFromParent(parent: any, child: any) {
    const parentRect = parent.getBoundingClientRect();
    const childRect = child.getBoundingClientRect();

    return {
      left: childRect.left - parentRect.left,
      top: childRect.top - parentRect.top,
    };
  }

  // Helper function to calculate popup offset
  const calculatePopupOffset = (offsetX: any, offsetY: any, popupRef: any, containerRef: any) => {
    let offSetValues = { left: offsetX, top: offsetY };

    if (popupRef.value) {
      if (offSetValues.top + popupRef.value.offsetHeight > containerRef.value.offsetHeight) {
        offSetValues.top -= popupRef.value.offsetHeight;
      }
      if (offSetValues.left + popupRef.value.offsetWidth > containerRef.value.offsetWidth) {
        offSetValues.left -= popupRef.value.offsetWidth;
      }
    }

    return offSetValues;
  };

  const getOriginalQueryAndStream = (
    queryDetails: any,
    metadata: any,
    source: QuerySource = { run: 0, panelQuery: 0 },
  ) => {
    const originalQuery = metadata?.value?.queries[source.run]?.query;
    const streamName = queryDetails?.queries[source.panelQuery]?.fields?.stream;
    const streamType = queryDetails?.queries[source.panelQuery]?.fields?.stream_type;

    if (!originalQuery || !streamName) {
      return null;
    }

    return { originalQuery, streamName, streamType };
  };

  // A merged multi-query series names its run and panel query; trust them only when they agree.
  const seriesQuerySource = (series: SeriesQueryRef | undefined): QuerySource | null => {
    const run = series?._queryIndex ?? 0;
    const panelQuery = series?._panelQueryIndex ?? 0;
    const runPanelQuery = metadata?.value?.queries?.[run]?.panelQueryIndex ?? run;
    return runPanelQuery === panelQuery ? { run, panelQuery } : null;
  };

  const calculateTimeRange = async (
    hoveredTimestamp: number | null,
    interval: number | undefined,
  ) => {
    if (interval && hoveredTimestamp) {
      const startTime = hoveredTimestamp; // hovertedTimestamp is in microseconds
      return {
        startTime,
        endTime: startTime + interval,
      };
    }
    // The panel read the whole enrichment table, so the logs page opens on that same span.
    const tableRange = await getEnrichmentTableRange(getStream, panelSchema.value);
    if (tableRange) return { startTime: tableRange.from, endTime: tableRange.to };
    return {
      startTime: selectedTimeObj.value.start_time.getTime(),
      endTime: selectedTimeObj.value.end_time.getTime(),
    };
  };

  // The span a click covers: its segment, heatmap column or histogram bucket, else the panel range.
  const clickedTimeRange = async (params: any) => {
    const type = panelSchema.value.type;
    if (isRowTimeline(type)) {
      const segment = stateTimelineDrilldownSeries(params);
      return { startTime: segment.__start * 1000, endTime: segment.__end * 1000 };
    }
    const columnRange = type === "heatmap" ? heatmapColumnRange(params) : null;
    if (columnRange) return columnRange;
    // A host map cell spans the whole panel range; its value[0] is a cell index, not a time.
    const hoveredTime =
      type === "heatmap" || type === "hostmap"
        ? null
        : type === "boxplot"
          ? boxplotDrilldownTime(panelSchema.value, panelData?.value?.options, params)
          : params?.value?.[0];
    const hoveredTimestamp = hoveredTime
      ? getUTCTimestampFromZonedTimestamp(hoveredTime, store.state.timezone)
      : null;
    return calculateTimeRange(hoveredTimestamp, intervalMicro.value);
  };

  // A breakdown series keeps its raw breakdown value apart from the name it is drawn with.
  const clickedSeriesName = (params: any) => {
    const seriesIndex = params?.seriesIndex;
    const series =
      seriesIndex !== undefined ? panelData.value?.options?.series?.[seriesIndex] : undefined;
    return series ? series.originalSeriesName : params?.seriesName;
  };

  const parseQuery = async (originalQuery: string, parser: any) => {
    try {
      return parser.astify(originalQuery);
    } catch (error) {
      return null;
    }
  };

  // Charts that fold NULL into the blank group draw it from both kinds of rows.
  const breakdownFilter = (column: string, value: string, nullIsBlank: boolean): string => {
    if (value === NULL_BREAKDOWN_VALUE) return `${column} IS NULL`;
    if (value === "")
      return nullIsBlank ? `(${column} = '' OR ${column} IS NULL)` : `${column} = ''`;
    return `${column} = '${escapeSqlLiteral(String(value))}'`;
  };

  const columnRefName = (ref: SqlColumnRef | undefined): string | undefined =>
    typeof ref?.column === "string" ? ref.column : ref?.column?.expr?.value;

  // A field alias names a query output; only one that is a bare stream column can be filtered.
  const sourceColumn = (
    columns: SqlSelectColumn[] | undefined,
    field: BreakdownField | undefined,
  ): { table?: string | null; name: string } | undefined => {
    if (!field?.alias || field.isDerived) return undefined;
    const selected = (columns ?? []).find(
      (column) => (column?.as ?? columnRefName(column?.expr)) === field.alias,
    );
    if (selected?.expr?.type !== "column_ref") return undefined;
    const name = columnRefName(selected.expr);
    return name ? { table: selected.expr.table, name } : undefined;
  };

  const breakdownSourceColumn = (
    columns: SqlSelectColumn[] | undefined,
    field: BreakdownField | undefined,
  ): string | undefined => {
    const column = sourceColumn(columns, field);
    return column?.table ? `${column.table}.${column.name}` : column?.name;
  };

  const isPlainSelect = (ast: any): boolean =>
    !ast.with &&
    !ast._next &&
    !ast.set_op &&
    Array.isArray(ast.from) &&
    ast.from.length === 1 &&
    !ast.from[0]?.expr;

  const heatmapRowFilter = (
    ast: any,
    querySource: QuerySource | null,
    params: any,
  ): string | undefined => {
    const query = querySource ? panelSchema.value.queries[querySource.panelQuery] : undefined;
    const field = query?.fields?.y?.[0];
    const { row } = heatmapCellValues(params);
    // Only one plain SELECT is sure to name columns of the stream the logs come from.
    if (!field || row === undefined || !isPlainSelect(ast)) return undefined;

    const qualifier = (table: string | null | undefined) =>
      table ? `${quoteSqlIdentifierIfNeeded(table)}.` : "";
    const column = sourceColumn(ast.columns, field);
    if (column) {
      return qualifier(column.table) + fieldPredicate({ field: column.name, value: row });
    }
    const bucketing = heatmapYBucketing(panelSchema.value.config);
    if (query.customQuery !== false || !isPlainYField(field) || !bucketing) return undefined;
    const { field: name, streamAlias } = field.args[0].value;
    return heatmapYBucketCondition(
      qualifier(streamAlias) + quoteSqlIdentifierIfNeeded(name),
      row,
      bucketing.bucket,
    );
  };

  const buildWhereClause = (ast: any, breakdownCondition?: string): string => {
    let whereClause = ast?.where
      ? parser.sqlify({ type: "select", where: ast.where }).slice("SELECT".length)
      : "";

    if (breakdownCondition) {
      whereClause += whereClause ? ` AND ${breakdownCondition}` : ` WHERE ${breakdownCondition}`;
    }

    return whereClause;
  };

  // Table cell → Logs drilldown: drillable = a plain column_ref (aggregates invalid in WHERE).
  const cellDrilldownFields: any = ref(new Map());
  const cellDrilldownByQuery: any = ref(new Map());
  // SELECT * / dynamic-columns tables: every column id is drillable (see wildcard branch).
  const cellDrilldownWildcard: any = ref(null);

  const drilldownColumnAliases = computed<string[]>(
    () => Array.from(cellDrilldownFields.value.keys()) as string[],
  );
  const drilldownAllColumns = computed(() => !!cellDrilldownWildcard.value);

  const isSelectStar = (ast: any): boolean =>
    Array.isArray(ast?.columns) &&
    ast.columns.some((col: any) => col?.expr?.column === "*" || col?.expr?.type === "star");

  // The SELECT of an executed query, or null when it is not one; its WHERE is never read.
  const parseSelectColumns = (executedQuery: string): any => {
    // astify() is exponential in WHERE nesting; only SELECT/FROM are read.
    const parseTarget = stripWherePredicate(executedQuery);
    if (maxParenDepth(parseTarget) > SQL_PARSE_MAX_DEPTH) return null;
    try {
      const parsed = parser.astify(parseTarget);
      const ast = Array.isArray(parsed) ? parsed[0] : parsed;
      return ast?.type === "select" ? ast : null;
    } catch {
      return null;
    }
  };

  const computeCellDrilldownFields = async () => {
    const map = new Map<string, any>();
    const byQuery = new Map<number, Map<string, any>>();
    let wildcard: any = null;
    const schema = panelSchema.value;
    if (!schema || schema.type !== "table" || schema.queryType === "promql") {
      cellDrilldownFields.value = map;
      cellDrilldownByQuery.value = byQuery;
      cellDrilldownWildcard.value = null;
      return;
    }
    if (!parser) await importSqlParser();

    const queries = schema.queries ?? [];
    const singleQuery = queries.length === 1;

    queries.forEach((query: any, queryIndex: number) => {
      const executedQuery = metadata?.value?.queries?.[queryIndex]?.query ?? query?.query;
      const streamName = query?.fields?.stream;
      const streamType = query?.fields?.stream_type;
      if (!executedQuery || !streamName) return;

      const ast = parseSelectColumns(executedQuery);
      if (!ast) return;

      const isJoin = (ast.from?.length ?? 0) > 1;

      const aliasToStream = new Map<string, string>();
      (Array.isArray(ast.from) ? ast.from : []).forEach((f: any) => {
        if (!f?.table) return;
        if (f.as) aliasToStream.set(f.as, f.table);
        aliasToStream.set(f.table, f.table);
      });

      const fields = extractFields(ast, "_timestamp", parser);

      // SELECT *: resolve drillable columns by id at click time (needs the response).
      if (!fields.length && !isJoin && singleQuery && isSelectStar(ast)) {
        wildcard = { streamName, streamType, query: executedQuery };
        return;
      }

      const perQuery = new Map<string, any>();
      fields.forEach((field: any) => {
        if (field.aggregationFunction || !field.column) return;
        const resolvedStream = field.streamAlias
          ? (aliasToStream.get(field.streamAlias) ?? streamName)
          : streamName;
        const entry = {
          column: field.column,
          streamName: resolvedStream,
          streamType,
          query: executedQuery,
          isJoin,
        };
        map.set(field.alias, entry);
        perQuery.set(field.alias, entry);
      });
      if (perQuery.size) byQuery.set(queryIndex, perQuery);
    });

    cellDrilldownFields.value = map;
    cellDrilldownByQuery.value = byQuery;
    cellDrilldownWildcard.value = wildcard;
  };

  watch(
    () => [
      metadata?.value?.queries,
      panelSchema.value?.queries,
      panelSchema.value?.type,
      panelSchema.value?.queryType,
    ],
    () => {
      computeCellDrilldownFields();
    },
    { immediate: true, deep: true },
  );

  const replaceVariablesValue = (
    query: any,
    currentDependentVariablesData: any,
    panelSchema: any,
  ) => {
    // Normalize spaces inside variable syntax before replacement
    query = normalizeVariableSyntax(query);
    const queryType = panelSchema?.value?.queryType;

    const variablesByName = new Map<string, any>();
    currentDependentVariablesData?.forEach((variable: any) => {
      if (!variablesByName.has(variable.name)) variablesByName.set(variable.name, variable);
    });

    const resolve = ({ name, format, sides }: VariablePlaceholder) => {
      const variable = variablesByName.get(name);

      if (!Array.isArray(variable.value)) {
        const dateText = formatDateVariable(variable, format);
        return dateText !== undefined
          ? escapeSqlLiteral(String(dateText), sides)
          : variable.value === null
            ? ""
            : escapeSqlLiteral(String(variable.value), sides);
      }

      const singleQuoted = variable.value
        .map((value: any) => `'${escapeSqlLiteral(String(value))}'`)
        .join(",");
      switch (format) {
        case "csv":
          return variable.value.join(",");
        case "pipe":
          return variable.value.join("|");
        case "doublequote":
          return variable.value.map((value: any) => `"${value}"`).join(",");
        case "singlequote":
          return singleQuoted;
        default:
          return queryType === "sql" ? singleQuoted : variable.value.join("|");
      }
    };
    return queryType === "promql"
      ? replaceVariablePlaceholders(query, variablesByName.keys(), resolve)
      : replaceSqlVariablePlaceholders(query, variablesByName.keys(), resolve);
  };

  const constructLogsUrl = (
    streamName: string,
    calculatedTimeRange: { startTime: number; endTime: number },
    encodedQuery: string,
    streamType: string,
    currentUrl: string,
  ) => {
    const logsUrl = new URL(currentUrl + "/logs");
    logsUrl.searchParams.set("stream_type", streamType);
    logsUrl.searchParams.set("stream", streamName);
    logsUrl.searchParams.set("from", calculatedTimeRange.startTime.toString());
    logsUrl.searchParams.set("to", calculatedTimeRange.endTime.toString());
    logsUrl.searchParams.set("sql_mode", "true");
    logsUrl.searchParams.set("query", encodedQuery);
    logsUrl.searchParams.set("org_identifier", store.state.selectedOrganization.identifier);
    if (store.state.zoConfig.quick_mode_enabled) {
      logsUrl.searchParams.set("quick_mode", "true");
    } else {
      logsUrl.searchParams.set("quick_mode", "false");
    }
    logsUrl.searchParams.set("show_histogram", "false");

    return logsUrl;
  };

  // Cross-linking: convert URL using fieldΓåÆalias mapping
  const crossLinkToDrilldownUrl = (
    url: string,
    fields: Array<{ name: string; alias?: string }>,
  ): string => {
    const aliasMap: Record<string, string> = {};
    for (const f of fields) {
      aliasMap[f.name] = f.alias || f.name;
    }
    return url.replace(
      /(?:\{\{\s*(\w+)\s*\}\})|(?:\$?\{\s*(\w+)\s*\})/g,
      (_match: string, mustacheField: string, dollarField: string) => {
        const fieldName = mustacheField || dollarField;
        const resolved = aliasMap[fieldName] || fieldName;
        return '${row.field["' + resolved + '"]}';
      },
    );
  };

  // Cross-linking: merge stream + org links with field-level replacement
  const getCrossLinkDrilldownItems = (): any[] => {
    const { stream_links = [], org_links = [] } = crossLinksData.value || {};

    // Collect all fields covered by stream links
    const streamCoveredFields = new Set<string>();
    for (const link of stream_links) {
      for (const f of link.fields) {
        if (f.alias) streamCoveredFields.add(f.name);
      }
    }

    // Start with all stream links
    const result: any[] = stream_links.map((link: any) => ({
      name: link.name,
      type: "byUrl",
      targetBlank: true,
      data: {
        url: crossLinkToDrilldownUrl(link.url, link.fields),
        _rawUrl: link.url,
        _fields: link.fields,
      },
      _isCrossLink: true,
    }));

    // Add org links only if they have at least one matched field NOT covered by stream
    for (const link of org_links) {
      const matchedFields = link.fields.filter((f: any) => f.alias);
      const hasUncovered = matchedFields.some((f: any) => !streamCoveredFields.has(f.name));
      if (matchedFields.length > 0 && !hasUncovered) continue;

      result.push({
        name: link.name,
        type: "byUrl",
        targetBlank: true,
        data: {
          url: crossLinkToDrilldownUrl(link.url, link.fields),
          _rawUrl: link.url,
          _fields: link.fields,
        },
        _isCrossLink: true,
      });
    }

    return result;
  };

  const hidePopupsAndOverlays = () => {
    drilldownMenuOpen.value = false;
    if (drilldownPopUpRef.value) {
      drilldownPopUpRef.value.style.display = "none";
    }
    if (annotationPopupRef.value) {
      annotationPopupRef.value.style.display = "none";
    }
    isCursorOverPanel.value = false;
  };

  // Mirrors getAnnotationsData's own xAxis computation, so the manual annotation lands exactly on the band.
  const queryMarkerStart = (marker: { start_time?: number } | null | undefined) =>
    marker?.start_time
      ? toZonedTime(new Date(marker.start_time / 1000), store.state.timezone)
      : null;

  // A metric value is drawn by renderItem, so the click carries no value; the clicked cell holds it.
  const metricSeriesVariables = (params: { seriesIndex?: number } | undefined) => {
    if (panelSchema.value.type !== "metric" || params?.seriesIndex === undefined) return {};
    const cell = panelData.value?.options?.series?.[params.seriesIndex];
    return cell ? { __name: cell._metricName ?? "", __value: cell._metricRaw ?? "" } : {};
  };

  // The point menu's View logs / View traces section; null while the menu shows none.
  const pointExplore = ref<PointExplore | null>(null);
  // Each click supersedes the correlation lookup of the one before.
  let pointRequest = 0;

  const pointSeries = (params: any) =>
    params?.seriesIndex !== undefined
      ? panelData.value?.options?.series?.[params.seriesIndex]
      : undefined;

  // A PromQL pie slice or plain h-bar is one series of its own, so its tags sit on the data item.
  const pointTag = (
    params: any,
    key: "_labels" | "_panelQueryIndex" | "_resultIndex" | "_queryIndex",
  ) => {
    const item = params?.data;
    // A PromQL heatmap cell is [column, row, value]; its row names the series it came from.
    const rows = pointSeries(params)?._rows;
    if (Array.isArray(rows) && Array.isArray(item)) return rows[item[1]]?.[key];
    const own = item && typeof item === "object" && !Array.isArray(item) ? item[key] : undefined;
    return own ?? pointSeries(params)?.[key];
  };

  // A SQL series' _queryIndex counts drawn results; hidden queries still run, so the host maps it.
  // A bar gauge draws every query's bars in one series, so each bar carries its own.
  const sqlSeriesOrigin = (
    params: any,
  ): { resultIndex: number; panelQueryIndex: number } | null => {
    // A heatmap with one query drawn is not merged, so its series has no number.
    const untagged = panelSchema.value?.type === "heatmap" ? 0 : undefined;
    const position = pointTag(params, "_queryIndex") ?? untagged;
    if (panelSchema.value?.queryType === "promql" || typeof position !== "number") return null;
    const resultIndex = sqlResultIndex ? sqlResultIndex(position) : position;
    if (resultIndex === undefined) return null;
    const panelQueryIndex = metadata?.value?.queries?.[resultIndex]?.panelQueryIndex;
    return { resultIndex, panelQueryIndex: panelQueryIndex ?? resultIndex };
  };

  // A funnel stage shown as "(empty)" or "(null)" keeps its own value as rawName.
  const funnelStage = (params: any): string | null =>
    params?.data && typeof params.data === "object" && "rawName" in params.data
      ? params.data.rawName
      : String(params?.name ?? "");

  // A dial drawn as "(null)" or "(empty)" keeps rawName "" for its blank label, a whitespace one its own.
  const dialLabel = (params: any): unknown => {
    const rawName = params?.data?.rawName;
    if (typeof rawName !== "string") return params?.name;
    if (rawName !== "") return rawName;
    return params?.name === categoryAxisLabel(null) ? null : "";
  };

  const clickedLabel = (params: any): unknown => {
    const type = panelSchema.value?.type;
    if (type === "funnel") return funnelStage(params);
    return type === "gauge" || type === "bar-gauge" ? dialLabel(params) : params?.name;
  };

  const pointQueryIndex = (params: any): number | null => {
    const queries = panelSchema.value?.queries ?? [];
    if (panelSchema.value?.type === "funnel") {
      return funnelStageQuery(panelSchema.value, data.value ?? [], funnelStage(params));
    }
    const firstVisible = Math.max(
      0,
      queries.findIndex((q: any) => !q?.config?.hide),
    );
    // A tile carries no query of its own; treeOpensPointMenu admits only one visible query.
    if (isPathChart(panelSchema.value?.type)) return firstVisible;
    const index = sqlSeriesOrigin(params)?.panelQueryIndex ?? pointTag(params, "_panelQueryIndex");
    // An untagged series is never a hidden query's: those are not drawn.
    return typeof index === "number" && queries[index] ? index : firstVisible;
  };

  // A multi-field category chart draws one axis per x and breakdown field, row-aligned by dataIndex.
  const axisFieldValues = (params: any, query: any): Map<string, unknown> | undefined => {
    const fields = [...(query?.fields?.x ?? []), ...(query?.fields?.breakdown ?? [])];
    const options = panelData.value?.options;
    const axes = isHorizontalBarChart(panelSchema.value?.type) ? options?.yAxis : options?.xAxis;
    const index = params?.dataIndex;
    if (fields.length < 2 || !Array.isArray(axes) || axes.length !== fields.length)
      return undefined;
    if (typeof index !== "number") return undefined;
    const values: [string, unknown][] = fields.map((field: any, i: number) => [
      field.alias,
      axes[i]?.data?.[index],
    ]);
    // Only trust the axes when they agree with what the click itself names.
    const seriesValue = clickedSeriesName(params);
    const breakdownAt = query?.fields?.x?.length ?? 0;
    const agrees =
      String(values[0][1]) === String(params?.name) &&
      (seriesValue === undefined ||
        !query?.fields?.breakdown?.length ||
        String(values[breakdownAt]?.[1]) === String(seriesValue));
    return agrees ? new Map(values) : undefined;
  };

  // An h-bar draws time on a category axis, so only its x field tells whether it is a time chart.
  const pointTimeAxis = (): boolean => {
    const schema = panelSchema.value;
    if (schema?.queryType === "promql") return true;
    if (isHorizontalBarChart(schema?.type)) {
      const timestamp = store.state.zoConfig?.timestamp_column ?? "_timestamp";
      return (schema.queries?.[0]?.fields?.x ?? []).some((f: any) => isTimeXField(f, timestamp));
    }
    return panelData.value?.extras?.isTimeSeries === true;
  };

  const pointClick = (params: any, family: PointFamily, query: any): PointClick => {
    if (family !== "heatmap") {
      return {
        name: clickedLabel(params),
        seriesValue: clickedSeriesName(params),
        // A tile keeps its raw path when a level stands in for NULL or "".
        path: params?.data?.rawPath ?? params?.data?.path,
        fieldValues: family === "category" ? axisFieldValues(params, query) : undefined,
      };
    }
    const { column, row } = heatmapCellValues(params);
    return { heatmapRow: row, heatmapColumn: heatmapColumnRange(params) ? undefined : column };
  };

  // Keyed by the executed SQL, so a repeat click on an unchanged query skips the costly astify.
  const customColumnsCache = new Map<string, Map<string, string>>();

  // A custom SQL field is named by its result alias; only the query says which column it reads.
  const customQueryColumns = async (
    queryIndex: number,
    resultIndex: number,
  ): Promise<Map<string, string>> => {
    const sql = executedQuery(queryIndex, resultIndex);
    if (!sql) return new Map();
    const cached = customColumnsCache.get(sql);
    if (cached) return cached;
    if (!parser) await importSqlParser();
    const columns = new Map<string, string>();
    const ast = parseSelectColumns(sql);
    if (ast) {
      extractFields(ast, "_timestamp", parser).forEach((field: any) => {
        if (!field.aggregationFunction && field.column) columns.set(field.alias, field.column);
      });
    }
    customColumnsCache.set(sql, columns);
    return columns;
  };

  // The tables a custom query reads; a builder query reads its stream and its joins, so it never parses.
  const customQueryFrom = async (sql: string): Promise<unknown> => {
    if (!sql) return null;
    if (!parser) await importSqlParser();
    return parseSelectColumns(sql)?.from;
  };

  // A builder join or a custom SQL JOIN; either way the executed SQL reads more than one table.
  const queryJoinsStreams = async (queryIndex: number, resultIndex: number): Promise<boolean> => {
    const query = panelSchema.value?.queries?.[queryIndex];
    if (query?.joins?.length) return true;
    if (!query?.customQuery) return false;
    const from = await customQueryFrom(executedQuery(queryIndex, resultIndex));
    return Array.isArray(from) && from.length > 1;
  };

  // result_schema gives no WHERE for a CTE, subquery or set operation; only a plain SELECT's is kept.
  const selectShape = async (sql: string): Promise<"plain" | "nested" | "unparsed"> => {
    if (!parser) await importSqlParser();
    const ast = parseSelectColumns(sql);
    if (!ast) return "unparsed";
    return isPlainSelect(ast) ? "plain" : "nested";
  };

  // A logs panel's WHERE comes from result_schema, which a failed lookup, a non-plain query or an unparsed SELECT leaves incomplete.
  const logsPanelFilterDropped = async (queryIndex: number, resultIndex: number) => {
    const sql = executedQuery(queryIndex, resultIndex);
    if (!HAS_WHERE.test(sql)) return false;
    await ensureDrilldownSchema(queryIndex, true, resultIndex);
    if (schemaFailed) return true;
    if (!panelSchema.value?.queries?.[queryIndex]?.customQuery) return false;
    const shape = await selectShape(sql);
    if (shape === "nested") return true;
    // Without a parse the server's WHERE is trusted, as before the note existed.
    if (shape === "unparsed") return !panelBaseWhere.value;
    return topLevelWherePredicate(sql).count > 0 && !panelBaseWhere.value;
  };

  // result_schema gives a panel WHERE for logs streams only; a metrics or traces panel's comes from its
  // own SQL, and only from one plain SELECT on one stream, where it names that stream's columns.
  const panelSqlWhere = async (
    queryIndex: number,
    resultIndex: number,
  ): Promise<{ where: string; applied: boolean }> => {
    const sql = executedQuery(queryIndex, resultIndex);
    const { predicate, count } = topLevelWherePredicate(sql);
    if (!count) return { where: "", applied: true };
    const query = panelSchema.value?.queries?.[queryIndex];
    const from = query?.customQuery ? await customQueryFrom(sql) : null;
    const oneStream = query?.customQuery
      ? Array.isArray(from) && from.length === 1 && !!from[0]?.table && !from[0]?.expr
      : !query?.joins?.length;
    return predicate && oneStream
      ? { where: predicate, applied: true }
      : { where: "", applied: false };
  };

  // An h-bar time label is the raw histogram key in UTC, without a zone suffix.
  const labelTimestamp = (label: unknown): number | null => {
    if (typeof label === "number") return label > 1e14 ? label : label * 1000;
    const text = String(label ?? "");
    const ms = Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(text) ? text : `${text}Z`);
    return Number.isFinite(ms) ? ms * 1000 : null;
  };

  // The range the clicked series' own query ran over; a time-shifted query ran over an earlier one.
  const pointQueryRange = (resultIndex: number) => {
    const meta = metadata?.value?.queries?.[resultIndex];
    const startTime = Number(meta?.startTime ?? 0);
    const endTime = Number(meta?.endTime ?? 0);
    return {
      range: startTime && endTime ? { startTime, endTime } : null,
      // timeRangeGap.seconds holds milliseconds.
      shiftUs: Number(meta?.timeRangeGap?.seconds ?? 0) * 1000,
    };
  };

  // A stacked bar's value is a bare number, so its bucket's time comes from the series (seconds).
  const promqlPointUs = (params: any): number | null => {
    const series = pointSeries(params);
    const times = series?._timestamps;
    if (Array.isArray(times)) {
      // A heatmap's data index runs over every cell; its column is the cell's first value.
      const column = Array.isArray(series?._rows) ? params?.data?.[0] : params?.dataIndex;
      const seconds = Number(times[column ?? -1]);
      return Number.isFinite(seconds) ? seconds * 1_000_000 : null;
    }
    return getUTCTimestampFromZonedTimestamp(params?.value?.[0], store.state.timezone);
  };

  const pointTimeRange = async (
    params: any,
    family: PointFamily,
    queryIndex: number,
    resultIndex: number,
  ): Promise<{
    startTime: number;
    endTime: number;
    lookBack?: boolean;
  }> => {
    const { range, shiftUs } = pointQueryRange(resultIndex);
    if (family === "category") return range ?? calculateTimeRange(null, intervalMicro.value);
    // A shifted series is drawn moved forward by its shift, so the clicked bucket moves back.
    const unshift = (r: { startTime: number; endTime: number }) => ({
      startTime: r.startTime - shiftUs,
      endTime: r.endTime - shiftUs,
    });
    // A PromQL stacked bar names its bucket by the time it carries; see promqlPointUs below.
    const stackedPromqlTime =
      panelSchema.value?.queryType === "promql" && Array.isArray(pointSeries(params)?._timestamps);
    // An h-bar label is the primary query's histogram key; a shifted twin's bar sits on it by position.
    if (isHorizontalBarChart(panelSchema.value.type) && !stackedPromqlTime) {
      return unshift(await calculateTimeRange(labelTimestamp(params?.name), intervalMicro.value));
    }
    // A PromQL point is computed from the samples in the look-back before it, not a bucket after it.
    const pointUs =
      (family === "time" || family === "heatmap") && panelSchema.value?.queryType === "promql"
        ? promqlPointUs(params)
        : null;
    if (pointUs !== null) {
      const expression = executedQuery(queryIndex, resultIndex);
      // Each selector's own offset moves the samples it reads back (or forward, when negative).
      return { ...promqlPointWindow(pointUs - shiftUs, expression), lookBack: true };
    }
    const clicked = await clickedTimeRange(params);
    return family === "time" ? unshift(clicked) : clicked;
  };

  const sliceText = (target: PointTarget): I18nText => {
    const bounds = sliceBounds(target.startTime, target.endTime, store.state.timezone);
    return target.timeSlice === "panelRange"
      ? t("panel.pointExplore.wholeRange", bounds)
      : t("panel.pointExplore.slice", bounds);
  };

  const pointDetail = (target: PointTarget, extra: I18nText[] = []): I18nText =>
    [...(target.notes ?? []), ...extra].reduce<I18nText>(
      (detail, note) => t("panel.pointExplore.withNote", { detail, note }),
      target.filters.length
        ? t("panel.pointExplore.detail", {
            slice: sliceText(target),
            filters: filtersSummary(target.filters),
          })
        : sliceText(target),
    );

  const hiddenItem: PointExploreItem = { state: "hidden" };

  const lockedItem = (feature: string): PointExploreItem => ({
    state: "locked",
    detail: licenseLocks.lockedReason(feature),
  });

  const logsItem = (
    target: PointTarget,
    joinsStreams: boolean,
    filterDropped: boolean,
  ): PointExploreItem => {
    const availability = logsAvailability({
      queryType: panelSchema.value?.queryType,
      streamType: target.streamType,
      stream: target.stream,
      filters: target.filters,
      joinsStreams,
      isLocked: licenseLocks.isLocked,
    });
    if (availability.kind === "locked") return lockedItem(availability.feature);
    if (availability.kind === "joinsStreams") {
      return { state: "unavailable", detail: t("panel.pointExplore.joinedStreams") };
    }
    if (availability.kind === "blocked") return hiddenItem;
    const extra = filterDropped ? [t("panel.pointExplore.panelFilterNotApplied")] : [];
    return { state: "enabled", detail: pointDetail(target, extra) };
  };

  const correlationEnabled = () =>
    !!findRelatedTelemetry && correlationConfigured(config.isEnterprise, store.state.zoConfig);

  const correlationItem = (
    availability: { kind: string; feature?: string },
    target: PointTarget,
  ): PointExploreItem => {
    if (availability.kind === "locked") return lockedItem(availability.feature ?? "");
    if (availability.kind === "blocked") return hiddenItem;
    if (availability.kind === "correlate") {
      return { state: "pending", detail: t("panel.pointExplore.findingService") };
    }
    const skipped = target.panelWhere?.applied === false;
    return {
      state: "enabled",
      detail: pointDetail(target, skipped ? [t("panel.pointExplore.panelFilterNotApplied")] : []),
    };
  };

  const availabilityInput = (target: PointTarget) => ({
    queryType: panelSchema.value?.queryType,
    streamType: target.streamType,
    hasGroupValues: target.filters.length > 0,
    correlationEnabled: correlationEnabled(),
    isLocked: licenseLocks.isLocked,
  });

  const tracesItem = (target: PointTarget): PointExploreItem =>
    correlationItem(tracesAvailability(availabilityInput(target)), target);

  const metricsItem = (target: PointTarget): PointExploreItem =>
    correlationItem(metricsAvailability(availabilityInput(target)), target);

  // Empty when neither the stream nor a single service scopes it, so nothing opens unfiltered.
  const streamFilters = (
    stream: { filters?: Record<string, string> },
    serviceName: string,
  ): FieldFilter[] => {
    const filters = Object.entries(stream.filters ?? {}).map(([field, value]) => ({
      field,
      value,
    }));
    if (filters.length || !serviceName) return filters;
    return [{ field: "service_name", value: serviceName }];
  };

  // An answer that names no service, or fits it in several places, reads as it does elsewhere.
  const correlatedDetail = (
    key: "panel.pointExplore.tracesForService" | "panel.pointExplore.metricsForService",
    data: CorrelationResponse,
    target: PointTarget,
    byName = false,
  ): I18nText => {
    const slice = sliceText(target);
    const service = data.service_name;
    const detail = service ? t(key, { service, slice }) : slice;
    const scope = placeScope(data, { byName }, () => undefined);
    if (!scope) return detail;
    const note = placeNoteText(t, scope, semanticGroups?.value ?? []);
    return t("panel.pointExplore.withNote", { detail, note });
  };

  const correlationSource = (streamType: string): TelemetryType =>
    streamType === "metrics" ? "metrics" : streamType === "traces" ? "traces" : "logs";

  // One lookup settles both the traces and the metrics row, after the menu has opened.
  const correlatePoint = async (request: number, target: PointTarget) => {
    const fields = Object.fromEntries(target.filters.map((f) => [f.field, f.value ?? ""]));
    let result: CorrelationResult | null = null;
    try {
      result = await findRelatedTelemetry!(
        { timestamp: target.startTime, fields },
        correlationSource(target.streamType),
        5,
        target.stream,
        { start: target.startTime, end: target.endTime },
        { orByName: true },
      );
    } catch {
      result = null;
    }
    const explore = pointExplore.value;
    if (request !== pointRequest || !explore) return;
    const data = result?.correlationData;
    const next: PointExplore = { ...explore };
    if (explore.traces.state === "pending") {
      const traceStream = data?.related_streams?.traces?.[0];
      const filters = traceStream ? streamFilters(traceStream, data?.service_name ?? "") : [];
      next.traces = hiddenItem;
      if (data && traceStream?.stream_name && filters.length) {
        next.tracesTarget = {
          stream: traceStream.stream_name,
          filter: filtersWhere("", filters),
          filters,
        };
        next.traces = {
          state: "enabled",
          detail: correlatedDetail(
            "panel.pointExplore.tracesForService",
            data,
            target,
            result?.byName,
          ),
        };
      }
    }
    if (explore.metrics.state === "pending") {
      const metricStreams = (data?.related_streams?.metrics ?? []).filter((s) => s.stream_name);
      const filters = metricStreams[0]
        ? streamFilters(metricStreams[0], data?.service_name ?? "")
        : [];
      next.metrics = hiddenItem;
      if (data && metricStreams.length && filters.length) {
        // The drawer reads the first related metric; Open in Metrics reaches the others.
        next.metricsTarget = { stream: metricStreams[0].stream_name, filters };
        next.metrics = {
          state: "enabled",
          detail: correlatedDetail(
            "panel.pointExplore.metricsForService",
            data,
            target,
            result?.byName,
          ),
        };
      }
    }
    if ([next.logs, next.traces, next.metrics].every((item) => item.state === "hidden")) {
      // Nothing is left in the point section; the right-click menu closes if it has nothing else.
      pointExplore.value = null;
      return;
    }
    pointExplore.value = next;
  };

  // The executed query has the dashboard variables resolved; the panel query is the fallback.
  const executedQuery = (queryIndex: number, resultIndex: number): string =>
    String(
      metadata?.value?.queries?.[resultIndex]?.query ??
        panelSchema.value?.queries?.[queryIndex]?.query ??
        "",
    );

  const visibleQueries = (schema: { queries?: Array<{ config?: { hide?: boolean } }> }) =>
    (schema?.queries ?? []).filter((query) => !query?.config?.hide).length;

  // A query's own label with its series placeholders taken out, else its number.
  const queryName = (queryIndex: number): I18nText => {
    const config = panelSchema.value?.queries?.[queryIndex]?.config ?? {};
    const label = String(config.query_label ?? config.promql_legend ?? "")
      .replace(/\{[^}]*\}/g, "")
      .trim();
    return label ? raw(label) : t("common.queryNumber", { index: queryIndex + 1 });
  };

  // Fills the point section for a click; false when the click has none or a newer click took over.
  const preparePointExplore = async (params: any): Promise<boolean> => {
    pointRequest += 1;
    const request = pointRequest;
    const schema = panelSchema.value;
    // A treemap or sunburst tile offers the point menu only where it can open something.
    const treeBlocked =
      isPathChart(schema?.type) &&
      !treeOpensPointMenu(schema, {
        correlationEnabled: correlationEnabled(),
        isLocked: licenseLocks.isLocked,
      });
    const family =
      allowPointExplore?.value && !treeBlocked
        ? pointFamily(schema?.type, pointTimeAxis(), schema?.queryType)
        : null;
    if (!family) {
      pointExplore.value = null;
      return false;
    }
    const queryIndex = pointQueryIndex(params);
    // A funnel stage that several queries share has no single query to open.
    if (queryIndex === null) {
      pointExplore.value = null;
      return false;
    }
    // A funnel's results are indexed by panel query; other charts' series carry their own result index
    // (a PromQL time shift runs as a result of its own, which _queryIndex leaves out).
    const resultIndex =
      schema.type === "funnel"
        ? queryIndex
        : (sqlSeriesOrigin(params)?.resultIndex ??
          pointTag(params, "_resultIndex") ??
          pointSeries(params)?._queryIndex ??
          0);
    const query = schema.queries?.[queryIndex];
    const isPromql = schema.queryType === "promql";
    // A PromQL heatmap cell that names no series would open another query's metric unfiltered.
    if (isPromql && family === "heatmap" && pointTag(params, "_resultIndex") === undefined) {
      pointExplore.value = null;
      return false;
    }
    const customColumns =
      !isPromql && query?.customQuery
        ? await customQueryColumns(queryIndex, resultIndex)
        : undefined;
    const rows = data.value?.[resultIndex];
    const seriesLabels: Record<string, string> | undefined = isPromql
      ? (pointTag(params, "_labels") ?? {})
      : undefined;
    const { filters, unfiltered } = pointGroupScope(
      query,
      schema,
      family,
      isPromql ? { seriesLabels } : pointClick(params, family, query),
      Array.isArray(rows) ? rows : undefined,
      customColumns,
    );
    const range = await pointTimeRange(params, family, queryIndex, resultIndex);
    const sameAs = (other: { startTime?: number; endTime?: number } | null) =>
      !!other && range.startTime === other.startTime && range.endTime === other.endTime;
    const wholeRange =
      sameAs(pointQueryRange(resultIndex).range) ||
      sameAs({
        startTime: selectedTimeObj.value?.start_time?.getTime?.(),
        endTime: selectedTimeObj.value?.end_time?.getTime?.(),
      });
    const promql = isPromql ? executedQuery(queryIndex, resultIndex) : undefined;
    const target: PointTarget = {
      queryIndex,
      resultIndex,
      stream: isPromql
        ? promqlMetricName(promql, seriesLabels) || (query?.fields?.stream ?? "")
        : (query?.fields?.stream ?? ""),
      streamType: isPromql ? "metrics" : query?.fields?.stream_type || "logs",
      startTime: range.startTime,
      endTime: range.endTime,
      timeSlice: range.lookBack
        ? "lookBack"
        : family === "category" || wholeRange
          ? "panelRange"
          : "bucket",
      filters,
    };
    const notes = [
      ...(visibleQueries(schema) > 1 ? [queryName(queryIndex)] : []),
      ...(unfiltered ? [t("panel.pointExplore.seriesNotFiltered")] : []),
    ];
    if (notes.length) target.notes = notes;
    // View logs reads its panel WHERE from result_schema; a metrics or traces panel carries its own.
    if (!isPromql && target.streamType !== "logs") {
      target.panelWhere = await panelSqlWhere(queryIndex, resultIndex);
    }
    const joinsStreams = !isPromql && (await queryJoinsStreams(queryIndex, resultIndex));
    if (request !== pointRequest) return false;
    const logs = logsItem(target, joinsStreams, false);
    const traces = tracesItem(target);
    // A metrics chart whose metric cannot be named has no stream to open.
    const metrics =
      target.streamType === "metrics" && !target.stream ? hiddenItem : metricsItem(target);
    if ([logs, traces, metrics].every((item) => item.state === "hidden")) {
      pointExplore.value = null;
      return false;
    }
    const baseWhere = target.panelWhere?.where ?? "";
    const direct = { filters, ...(baseWhere ? { baseWhere } : {}) };
    pointExplore.value = {
      target,
      logs,
      traces,
      metrics,
      tracesTarget:
        traces.state === "enabled"
          ? { stream: target.stream, filter: filtersWhere(baseWhere, filters), ...direct }
          : null,
      metricsTarget: metrics.state === "enabled" ? { stream: target.stream, ...direct } : null,
    };
    if (traces.state === "pending" || metrics.state === "pending") correlatePoint(request, target);
    if (logs.state === "enabled" && !isPromql && !joinsStreams && target.streamType === "logs") {
      noteDroppedFilter(request, target).catch(() => undefined);
    }
    return true;
  };

  // The result_schema lookup runs after the menu has opened, so it never delays it.
  const noteDroppedFilter = async (request: number, target: PointTarget) => {
    const dropped = await logsPanelFilterDropped(target.queryIndex, target.resultIndex);
    const explore = pointExplore.value;
    if (!dropped || request !== pointRequest || !explore) return;
    pointExplore.value = { ...explore, logs: logsItem(target, false, true) };
  };

  const onChartClick = async (params: any, ...args: any) => {
    // An exemplar marker opens its trace, never the drilldown menu or an annotation.
    if (isExemplarSeriesId(params?.seriesId)) {
      await onExemplarClick?.(params);
      return;
    }
    // A host map group header has a tooltip but is no cell to drill into.
    if (panelSchema.value.type === "hostmap" && params?.seriesIndex !== 0) return;
    // A treemap breadcrumb navigates the tiles and carries no series name or value.
    if (params?.selfType === "breadcrumb") return;
    const isMarker = params?.componentType === "markLine" || params?.componentType === "markArea";
    // Query-source markers are read-only and explain themselves on hover.
    const isQueryMarker = isMarker && !!params?.data?.annotationDetails?.source;
    const hasAnnotation = isMarker && !isQueryMarker;
    const hasDrilldown = panelSchema.value.config.drilldown?.length > 0;

    // Checked before the query-band early return below, so add-mode still places an annotation on a band.
    if (allowAnnotationsAdd.value) {
      if (isAddAnnotationMode.value) {
        if (hasAnnotation) {
          editAnnotation(params?.data?.annotationDetails);
        } else if (isQueryMarker) {
          handleAddAnnotation(queryMarkerStart(params?.data?.annotationDetails), null);
        } else {
          // A segment's start is its zoned x value, the same unit the other charts pass.
          const segmentStart = isRowTimeline(panelSchema.value.type)
            ? params?.value?.[0]
            : undefined;
          handleAddAnnotation(
            segmentStart ?? (params?.data?.[0] || params?.data?.time || params?.data?.name),
            null,
          );
        }
        return;
      }
    }

    // A query band lies over the bars, so its click must not drill down with the band's data.
    if (isQueryMarker) return;

    // Cross-links are fetched lazily (not on panel render) — resolve them now, before use.
    await ensureDrilldownSchema();

    // Store click parameters for drilldown (including cross-links)
    const crossLinkItems = getCrossLinkDrilldownItems();
    // A state timeline's drilldown reads a segment, so an annotation click only opens the annotation.
    const annotationOnly = hasAnnotation && isRowTimeline(panelSchema.value.type);
    const shouldShowDrilldown = !annotationOnly && (hasDrilldown || crossLinkItems.length > 0);

    if (shouldShowDrilldown) {
      drilldownParams = [params, args];
      const panelDrilldowns = panelSchema.value.config.drilldown ?? [];
      drilldownArray.value = [...panelDrilldowns, ...crossLinkItems];
    }

    // Calculate offset values based on chart type
    let offsetValues = { left: 0, top: 0 };
    if (panelSchema.value.type === "table") {
      offsetValues = getOffsetFromParent(chartPanelRef.value, params?.target);
      offsetValues.left += params?.offsetX;
      offsetValues.top += params?.offsetY;
    } else {
      offsetValues.left = params?.event?.offsetX;
      offsetValues.top = params?.event?.offsetY;
    }

    // Handle popup displays with priority
    if (shouldShowDrilldown) {
      // An item tooltip sits at the cursor, right where the menu opens, and would cover it.
      hideChartTooltip?.();
      // Show drilldown popup first
      drilldownPopUpRef.value.style.display = "block";
      drilldownMenuOpen.value = true;
      await nextTick();

      const drilldownOffset = calculatePopupOffset(
        offsetValues.left,
        offsetValues.top,
        drilldownPopUpRef,
        chartPanelRef,
      );

      drilldownPopUpRef.value.style.top = drilldownOffset.top + 5 + "px";
      drilldownPopUpRef.value.style.left = drilldownOffset.left + 5 + "px";
    } else if (hasAnnotation) {
      // Only show annotation popup if there's no drilldown
      const description = params?.data?.annotationDetails?.text;
      if (description) {
        selectedAnnotationData.value = params?.data?.annotationDetails;
        annotationPopupRef.value.style.display = "block";

        await nextTick();

        const annotationOffset = calculatePopupOffset(
          offsetValues.left,
          offsetValues.top,
          annotationPopupRef,
          chartPanelRef,
        );

        annotationPopupRef.value.style.top = annotationOffset.top + 5 + "px";
        annotationPopupRef.value.style.left = annotationOffset.left + 5 + "px";
      }
    }

    // Hide popups if no content to display
    if (!shouldShowDrilldown && (!hasAnnotation || !params?.data?.annotationDetails?.text)) {
      hidePopupsAndOverlays();
    }
  };

  // The `row` drilldown variable of the clicked table row (args are [row, index]).
  const getTableRowVariable = () => {
    const [row, index] = drilldownParams[1] ?? [];
    if (panelSchema.value.queryType === "promql") {
      // PromQL columns come from the series labels; `__legend__` and `__series__` are the table's own.
      const { __legend__: _legend, __series__: _series, ...rowFields } = row ?? {};
      return { field: rowFields, index };
    }
    const fields: any = {};
    panelSchema.value.queries.forEach((query: any) => {
      const panelFields: any = [
        ...(query.fields.x || []),
        ...(query.fields.y || []),
        ...(query.fields.z || []),
      ];
      // Both the label and the alias resolve, so either works in a drilldown template.
      panelFields.forEach((field: any) => {
        fields[getFieldLabel(field, panelSchema.value.config, query.customQuery)] =
          row?.[field.alias];
        fields[field.alias] = row?.[field.alias];
      });
    });
    return { field: fields, index };
  };

  const openDrilldown = async (index: any) => {
    // hide the drilldown pop up
    hidePopupsAndOverlays();

    // Handle cross-link items (they exist in drilldownArray but not in panelSchema.config.drilldown)
    const drilldownItem = drilldownArray.value[index];
    if (drilldownLockedReason(drilldownItem)) return;
    if (drilldownItem?._isCrossLink) {
      try {
        const rawUrl = drilldownItem.data._rawUrl;
        const linkFields = drilldownItem.data._fields || [];

        // Find the first matching field from cross-link's fields array that has a value
        let fieldName = "";
        let fieldValue: any = "";

        if (panelSchema.value?.type === "table" && drilldownParams[1]?.[0]) {
          // Table: row data is directly available
          const rowData = drilldownParams[1][0];
          for (const lf of linkFields) {
            const alias = lf.alias || lf.name;
            const val = rowData[alias] ?? rowData[lf.name];
            if (val !== undefined && val !== null) {
              fieldName = lf.name;
              fieldValue = val;
              break;
            }
          }
        } else {
          // Non-table: find value from raw query data or chart click
          const chartType = panelSchema.value?.type;
          const isPieOrDonut = NAMED_ITEM_TYPES.includes(chartType);
          const dataIndex = drilldownParams[0]?.dataIndex;
          const xAxisData = panelData.value?.options?.xAxis?.[0]?.data;

          // Build a record from raw data
          const record: Record<string, any> = {};
          const queryResult = data.value?.[0]?.result;
          const xFields = panelSchema.value?.queries?.[0]?.fields?.x || [];
          const breakdownFields = panelSchema.value?.queries?.[0]?.fields?.breakdown || [];

          let xAxisValue: any;
          if (isPieOrDonut) {
            // A stand-in tile matches the rows of the null or empty group it represents.
            xAxisValue =
              drilldownParams[0]?.data?.rawName !== undefined
                ? drilldownParams[0].data.rawName
                : drilldownParams[0]?.name;
          } else if (chartType === "heatmap") {
            xAxisValue = drilldownParams[0]?.value?.[0];
          } else {
            xAxisValue = xAxisData?.[dataIndex];
          }
          const seriesName = isPieOrDonut
            ? drilldownParams[0]?.name
            : clickedMatchName(drilldownParams[0]);

          if (isRowTimeline(chartType)) {
            Object.assign(
              record,
              stateTimelineSourceRecord(panelSchema.value, data.value, drilldownParams[0]),
            );
          } else if (chartType === "hostmap") {
            Object.assign(record, hostmapDrilldownSeries(drilldownParams[0]).labels);
          } else if (queryResult?.length > 0) {
            for (const row of queryResult) {
              let matches = true;
              if (xFields.length > 0 && xAxisValue !== undefined) {
                const cell = row[xFields[0].alias];
                const mismatch =
                  xAxisValue === null
                    ? cell !== null && cell !== undefined
                    : String(cell) !== String(xAxisValue);
                if (mismatch) matches = false;
              }
              if (matches && breakdownFields.length > 0 && seriesName && !isPieOrDonut) {
                if (String(row[breakdownFields[0].alias]) !== String(seriesName)) matches = false;
              }
              if (matches) {
                Object.assign(record, row);
                break;
              }
            }
          }

          // Find first matching field with a value
          for (const lf of linkFields) {
            const alias = lf.alias || lf.name;
            const val = record[alias] ?? record[lf.name];
            if (val !== undefined && val !== null) {
              fieldName = lf.name;
              fieldValue = val;
              break;
            }
          }
        }

        // Get time range
        const startTime = selectedTimeObj?.value?.start_time
          ? new Date(selectedTimeObj.value.start_time.toISOString()).getTime()
          : 0;
        const endTime = selectedTimeObj?.value?.end_time
          ? new Date(selectedTimeObj.value.end_time.toISOString()).getTime()
          : 0;

        // Get query
        const currentQuery =
          metadata?.value?.queries?.[0]?.query ?? panelSchema?.value?.queries?.[0]?.query ?? "";

        // Resolve the 6 fixed variables
        const resolvedUrl = rawUrl
          .replace(
            /(?:\{\{field\.__name\}\})|(?:\$\{field\.__name\})/g,
            encodeURIComponent(String(fieldName)),
          )
          .replace(
            /(?:\{\{field\.__value\}\})|(?:\$\{field\.__value\})/g,
            encodeURIComponent(String(fieldValue)),
          )
          .replace(/(?:\{\{start_time\}\})|(?:\$\{start_time\})/g, String(startTime))
          .replace(/(?:\{\{end_time\}\})|(?:\$\{end_time\})/g, String(endTime))
          .replace(/(?:\{\{query\}\})|(?:\$\{query\})/g, encodeURIComponent(currentQuery))
          .replace(
            /(?:\{\{query_encoded\}\})|(?:\$\{query_encoded\})/g,
            b64EncodeUnicode(currentQuery),
          );

        // The stream settings API stores cross-link URLs unvalidated, so guard the resolved value here.
        if (!isSafeNavigableUrl(resolvedUrl)) return;
        window.open(resolvedUrl, "_blank", "noopener,noreferrer");
      } catch (error) {
        console.error("Failed to open cross-link:", error);
      }
      return;
    }

    // if panelSchema exists
    if (panelSchema.value) {
      // check if drilldown data exists
      if (!panelSchema.value.config.drilldown || panelSchema.value.config.drilldown.length == 0) {
        return;
      }

      // find drilldown data
      const drilldownData = panelSchema.value.config.drilldown[index];

      const navigateToLogs = async () => {
        const queryDetails = panelSchema.value;
        if (!queryDetails) {
          return;
        }

        const seriesIndex = drilldownParams[0]?.seriesIndex;
        const clickedSeries: SeriesQueryRef | undefined =
          seriesIndex !== undefined ? panelData.value?.options?.series?.[seriesIndex] : undefined;
        const heatmapOrigin =
          queryDetails.type === "heatmap" ? sqlSeriesOrigin(drilldownParams[0]) : null;
        const querySource = heatmapOrigin
          ? { run: heatmapOrigin.resultIndex, panelQuery: heatmapOrigin.panelQueryIndex }
          : seriesQuerySource(clickedSeries);
        const { originalQuery, streamName, streamType } =
          getOriginalQueryAndStream(queryDetails, metadata, querySource ?? undefined) || {};
        if (!originalQuery || !streamName) return;

        const breakdown = queryDetails.queries[0].fields?.breakdown || [];

        const isStateTimeline = isRowTimeline(queryDetails.type);
        const cell =
          queryDetails.type === "hostmap" ? hostmapDrilldownSeries(drilldownParams[0]) : null;
        const segment = isStateTimeline ? stateTimelineDrilldownSeries(drilldownParams[0]) : null;
        const calculatedTimeRange = await clickedTimeRange(drilldownParams[0]);

        let modifiedQuery = originalQuery;

        // Check if this is a PromQL query - if so, skip auto mode SQL parsing
        const isPromQLQuery = panelSchema.value.queryType === "promql";

        if (drilldownData.data.logsMode === "auto" && !isPromQLQuery) {
          if (!parser) {
            await importSqlParser();
          }
          const ast = await parseQuery(originalQuery, parser);

          if (!ast) return;

          const tableAliases = ast.from
            ?.filter((fromEntry: any) => fromEntry.as)
            .map((fromEntry: any) => fromEntry.as);

          const aliasClause = tableAliases?.length ? ` AS ${tableAliases.join(", ")}` : "";

          // A series is filtered by its own query's breakdown, which it may lack.
          const seriesBreakdown = querySource
            ? (queryDetails.queries[querySource.panelQuery]?.fields?.breakdown ?? [])
            : [];
          // A host map cell is one entity, so the logs are filtered to it by its entity column.
          const breakdownColumn = cell
            ? hostmapEntityColumn(queryDetails)
            : breakdownSourceColumn(ast.columns, segment ? breakdown[0] : seriesBreakdown[0]);
          const uniqueSeriesName = cell
            ? cell.__name
            : segment
              ? segment.__name
              : clickedSeries
                ? clickedSeries.originalSeriesName
                : clickedMatchName(drilldownParams[0]);
          const breakdownValue = uniqueSeriesName;
          const isOthersBucket = breakdownValue === OTHERS_BREAKDOWN_VALUE;

          const isHeatmap = queryDetails.type === "heatmap";
          const seriesFilter =
            breakdownColumn && breakdownValue !== undefined && !isOthersBucket
              ? breakdownFilter(breakdownColumn, breakdownValue, !!(segment || cell))
              : undefined;
          // The row filter must narrow the whole panel WHERE, not only its last OR branch.
          if (isHeatmap && ast.where?.operator === "OR") ast.where.parentheses = true;
          const whereClause = buildWhereClause(
            ast,
            isHeatmap ? heatmapRowFilter(ast, querySource, drilldownParams[0]) : seriesFilter,
          );

          modifiedQuery = `SELECT * FROM "${streamName}"${aliasClause} ${whereClause}`;
        } else if (drilldownData.data.logsMode === "auto" && isPromQLQuery) {
          // For PromQL queries in auto mode, create a simple SELECT * query
          // since we can't parse PromQL syntax with SQL parser
          modifiedQuery = `SELECT * FROM "${streamName}"`;
        } else {
          // Create drilldown variables object exactly as you do for other drilldown types
          const drilldownVariables: any = {};

          // Add time range
          if (
            selectedTimeObj?.value?.start_time &&
            selectedTimeObj?.value?.start_time != "Invalid Date"
          ) {
            drilldownVariables.start_time = new Date(
              selectedTimeObj?.value?.start_time?.toISOString(),
            ).getTime();
          }
          if (
            selectedTimeObj?.value?.end_time &&
            selectedTimeObj?.value?.end_time != "Invalid Date"
          ) {
            drilldownVariables.end_time = new Date(
              selectedTimeObj?.value?.end_time?.toISOString(),
            ).getTime();
          }

          // Add query and encoded query from the clicked series' own query when known.
          drilldownVariables.query =
            metadata?.value?.queries[querySource?.run ?? 0]?.query ??
            panelSchema?.value?.queries[querySource?.panelQuery ?? 0]?.query ??
            "";
          drilldownVariables.query_encoded = b64EncodeUnicode(drilldownVariables.query);

          // Handle different chart types
          if (panelSchema.value.type == "table") {
            drilldownVariables.row = getTableRowVariable();
          } else if (isFlowChart(panelSchema.value.type)) {
            if (drilldownParams[0].dataType == "node") {
              drilldownVariables.node = {
                __name: drilldownParams[0]?.data?.rawName ?? drilldownParams[0]?.name ?? "",
                __value: drilldownParams[0]?.value ?? "",
              };
            } else {
              drilldownVariables.edge = {
                __source:
                  drilldownParams[0]?.data?.rawSource ?? drilldownParams[0]?.data?.source ?? "",
                __target:
                  drilldownParams[0]?.data?.rawTarget ?? drilldownParams[0]?.data?.target ?? "",
                __value: drilldownParams[0]?.data?.value ?? "",
              };
            }
          } else if (isStateTimeline) {
            drilldownVariables.series = segment;
          } else if (cell) {
            drilldownVariables.series = cell;
          } else {
            drilldownVariables.series = {
              ...seriesDrilldownVariables(drilldownParams[0]),
              ...metricSeriesVariables(drilldownParams[0]),
            };
          }

          variablesData?.value?.values?.forEach((variable: any) => {
            if (variable.type != "dynamic_filters") {
              drilldownVariables[variable.name] = variable.value;
            }
          });

          let queryWithReplacedPlaceholders = replaceVariablesValue(
            drilldownData?.data?.logsQuery,
            variablesData?.value?.values,
            panelSchema,
          );

          queryWithReplacedPlaceholders = replaceDrilldownToLogs(
            queryWithReplacedPlaceholders,
            drilldownVariables,
          );

          modifiedQuery = queryWithReplacedPlaceholders;
        }

        modifiedQuery = modifiedQuery.replace(/`/g, '"');

        const encodedQuery: any = b64EncodeUnicode(modifiedQuery);

        const pos = window.location.pathname.indexOf("/web/");
        const currentUrl =
          pos > -1
            ? window.location.origin + window.location.pathname.slice(0, pos) + "/web"
            : window.location.origin;

        const logsUrl = constructLogsUrl(
          streamName,
          calculatedTimeRange,
          encodedQuery,
          streamType,
          currentUrl,
        );

        try {
          if (drilldownData.targetBlank) {
            window.open(logsUrl.toString(), "_blank");
          } else {
            await store.dispatch("logs/setIsInitialized", false);
            await nextTick();
            await router.push({
              path: "/logs",
              query: Object.fromEntries(logsUrl.searchParams.entries()),
            });
          }
        } catch {
          /* ignore: best-effort navigation */
        }
      };

      // need to change dynamic variables to it's value using current variables, current chart data(params)
      // if pie, donut or heatmap then series name will come in name field
      // also, if value is an array, then last value will be taken
      const drilldownVariables: any = {};

      // selected start time and end time
      if (
        selectedTimeObj?.value?.start_time &&
        selectedTimeObj?.value?.start_time != "Invalid Date"
      ) {
        drilldownVariables.start_time = new Date(
          selectedTimeObj?.value?.start_time?.toISOString(),
        ).getTime();
      }

      if (selectedTimeObj?.value?.end_time && selectedTimeObj?.value?.end_time != "Invalid Date") {
        drilldownVariables.end_time = new Date(
          selectedTimeObj?.value?.end_time?.toISOString(),
        ).getTime();
      }

      // param to pass current query
      // use metadata query[replaced variables values] or panelSchema query
      const clickedSeriesIndex = drilldownParams[0]?.seriesIndex;
      const clickedSeries: SeriesQueryRef | undefined =
        clickedSeriesIndex !== undefined
          ? panelData.value?.options?.series?.[clickedSeriesIndex]
          : undefined;
      const clickedQuerySource =
        (panelSchema.value.type === "heatmap" ? sqlSeriesOrigin(drilldownParams[0]) : null) ??
        seriesQuerySource(clickedSeries);
      const clickedRunIndex =
        clickedQuerySource && "resultIndex" in clickedQuerySource
          ? clickedQuerySource.resultIndex
          : (clickedQuerySource?.run ?? 0);
      const clickedPanelQueryIndex =
        clickedQuerySource && "panelQueryIndex" in clickedQuerySource
          ? clickedQuerySource.panelQueryIndex
          : (clickedQuerySource?.panelQuery ?? 0);
      drilldownVariables.query =
        metadata?.value?.queries[clickedRunIndex]?.query ??
        panelSchema?.value?.queries[clickedPanelQueryIndex]?.query ??
        "";
      drilldownVariables.query_encoded = b64EncodeUnicode(drilldownVariables.query);

      // if chart type is 'table' then we need to pass the table name
      if (panelSchema.value.type == "table") {
        drilldownVariables.row = getTableRowVariable();
      } else if (isFlowChart(panelSchema.value.type)) {
        // if dataType is node then set node data
        // else set edge data
        if (drilldownParams[0].dataType == "node") {
          // set node data
          drilldownVariables.node = {
            __name: drilldownParams[0]?.data?.rawName ?? drilldownParams[0]?.name ?? "",
            __value: drilldownParams[0]?.value ?? "",
          };
        } else {
          // set edge data
          drilldownVariables.edge = {
            __source: drilldownParams[0]?.data?.rawSource ?? drilldownParams[0]?.data?.source ?? "",
            __target: drilldownParams[0]?.data?.rawTarget ?? drilldownParams[0]?.data?.target ?? "",
            __value: drilldownParams[0]?.data?.value ?? "",
          };
        }
      } else if (isRowTimeline(panelSchema.value.type)) {
        drilldownVariables.series = stateTimelineDrilldownSeries(drilldownParams[0]);
      } else if (panelSchema.value.type == "hostmap") {
        drilldownVariables.series = hostmapDrilldownSeries(drilldownParams[0]);
      } else {
        drilldownVariables.series = {
          ...seriesDrilldownVariables(drilldownParams[0]),
          ...metricSeriesVariables(drilldownParams[0]),
        };
      }

      variablesData?.value?.values?.forEach((variable: any) => {
        if (variable.type != "dynamic_filters") {
          drilldownVariables[variable.name] = variable.value;
        }
      });

      // if drilldown by url
      if (drilldownData.type == "byUrl") {
        try {
          // Guard the RESOLVED url. The form schema rejects a hostile one at
          // save time, but that is client-side only: a direct dashboard PUT
          // stores anything, and dashboards saved before the schema existed
          // are still in the DB. A variable VALUE can also carry a scheme.
          const urlVariables =
            drilldownVariables.series?.__path === undefined
              ? drilldownVariables
              : {
                  ...drilldownVariables,
                  series: {
                    ...drilldownVariables.series,
                    // Each segment is encoded on its own so a "/" inside a group value stays one segment.
                    __path: treemapPathSegments(drilldownParams[0])
                      .map((segment) => encodeURIComponent(segment))
                      .join("/"),
                  },
                };
          const resolved = replaceUrlPlaceholders(
            drilldownData.data.url,
            urlVariables,
            new Set(["series.__path"]),
          );
          if (!isSafeNavigableUrl(resolved)) {
            showErrorNotification(t("dashboard.invalidUrl"));
            return;
          }
          // open url
          return window.open(
            resolved,
            drilldownData.targetBlank ? "_blank" : "_self",
            "noopener,noreferrer",
          );
        } catch {
          /* ignore: best-effort window.open */
        }
      } else if (drilldownData.type == "logs") {
        try {
          navigateToLogs();
        } catch (error) {
          showErrorNotification(t("dashboard.failedToNavigateToLogs"));
        }
      } else if (drilldownData.type == "byDashboard") {
        // we have folder, dashboard and tabs name
        // so we have to get id of folder, dashboard and tab

        // get folder id
        await getFoldersList(store);
        const folderId = store.state.organizationData.folders.find(
          (folder: any) => folder.name == drilldownData.data.folder,
        )?.folderId;

        if (!folderId) {
          return;
        }

        // get dashboard id
        const allDashboardData = await getAllDashboardsByFolderId(store, folderId);

        const dashboardId = allDashboardData?.find(
          (dashboard: any) => dashboard.title === drilldownData.data.dashboard,
        )?.dashboardId;

        const dashboardData = await getDashboard(store, dashboardId, folderId);

        if (!dashboardData) {
          return;
        }

        // get tab id
        const tabId =
          dashboardData.tabs.find((tab: any) => tab.name == drilldownData.data.tab)?.tabId ??
          dashboardData.tabs[0].tabId;

        // A view URL's panelId opens View Panel, so the source panel's id is never passed on.
        const { panelId: _sourcePanel, ...passedQuery } = route.query as Record<string, any>;

        // if targetBlank is true then create new url
        // else made changes in current router only
        if (drilldownData.targetBlank) {
          // get current origin
          const pos = window.location.pathname.indexOf("/web/");
          // if there is /web/ in path
          // url will be: origin from window.location.origin + pathname up to /web/ + /web/
          let currentUrl: any =
            pos > -1
              ? window.location.origin + window.location.pathname.slice(0, pos) + "/web"
              : window.location.origin;

          // always, go to view dashboard page
          currentUrl += "/dashboards/view?";

          const url = new URL(currentUrl);

          // The router holds a repeated key as an array, and new URLSearchParams(query) would join it into one value.
          if (drilldownData.data.passAllVariables) {
            Object.entries(passedQuery).forEach(([key, value]) => {
              (Array.isArray(value) ? value : [value]).forEach((item) =>
                url.searchParams.append(key, item),
              );
            });
          }

          // set variables provided by user
          drilldownData.data.variables.forEach((variable: any) => {
            if (variable?.name?.trim() && resolvesToValue(variable?.value, drilldownVariables)) {
              url.searchParams.set(
                "var-" + replacePlaceholders(variable.name, drilldownVariables),
                replacePlaceholders(variable.value, drilldownVariables),
              );
            }
          });
          url.searchParams.set("org_identifier", store.state.selectedOrganization.identifier);
          url.searchParams.set("dashboard", dashboardData.dashboardId);
          url.searchParams.set("folder", folderId);
          url.searchParams.set("tab", tabId);
          currentUrl = url.toString();

          window.open(currentUrl, "_blank");
        } else {
          let oldParams: any = {};
          // if pass all variables is true
          if (drilldownData.data.passAllVariables) {
            oldParams = { ...passedQuery };
          }

          drilldownData.data.variables.forEach((variable: any) => {
            if (variable?.name?.trim() && resolvesToValue(variable?.value, drilldownVariables)) {
              oldParams["var-" + replacePlaceholders(variable.name, drilldownVariables)] =
                replacePlaceholders(variable.value, drilldownVariables);
            }
          });

          // make changes in router
          const pushQuery = {
            ...oldParams,
            org_identifier: store.state.selectedOrganization.identifier,
            dashboard: dashboardData.dashboardId,
            folder: folderId,
            tab: tabId,
          };
          await router.push({
            path: "/dashboards/view",
            query: pushQuery,
          });
          // ViewDashboard's var-* watcher detects the route change and calls
          // updateInitialVariableValues() directly via component ref — no emit needed.
        }
      }
    }
    return;
  };

  // Cross-links + panel WHERE both come from result_schema. This is LAZY: a dashboard refresh
  // must NOT fire one result_schema per panel — it's fetched on the first drilldown interaction
  // (chart click / cell search icon) and cached PER QUERY. Multi-query panels fetch one schema
  // per clicked query index, on demand, so clicking a 2nd-query cell fetches that query's schema.
  interface DrilldownSchema {
    crossLinks: { stream_links: unknown[]; org_links: unknown[] };
    baseWhere: string;
    whereByStream: Record<string, string>;
  }
  const EMPTY_SCHEMA: DrilldownSchema = {
    crossLinks: { stream_links: [], org_links: [] },
    baseWhere: "",
    whereByStream: {},
  };
  // Keyed by executed query string (not index) so identical queries share one fetch.
  const schemaCache = new Map<string, DrilldownSchema>();
  const schemaInFlight = new Map<string, Promise<void>>();
  let schemaFailed = false;

  // Reflect a resolved schema onto the shared refs the consumers read.
  const applyDrilldownSchema = (s: DrilldownSchema, failed = false) => {
    schemaFailed = failed;
    crossLinksData.value = s.crossLinks;
    panelBaseWhere.value = s.baseWhere;
    panelWhereByStream.value = s.whereByStream;
  };

  const resetDrilldownSchema = () => {
    schemaCache.clear();
    schemaInFlight.clear();
    customColumnsCache.clear();
    applyDrilldownSchema(EMPTY_SCHEMA);
  };

  // Fetch cross-links + WHERE for the clicked query, once, on demand, and apply them to the
  // shared refs. Concurrent callers of the same query share the in-flight promise; a repeat
  // click on a query already fetched hits the cache. `queryIndex` selects the multi-query cell.
  // `needWhere` fetches the panel WHERE even with cross-linking off; chart clicks need only links.
  const ensureDrilldownSchema = async (
    queryIndex = 0,
    needWhere = false,
    resultIndex = queryIndex,
  ): Promise<void> => {
    const query =
      metadata.value?.queries?.[resultIndex]?.query ||
      panelSchema.value?.queries?.[queryIndex]?.query ||
      "";
    // result_schema errors for non-logs streams (metrics, traces, enrichment_tables).
    const streamType = panelSchema.value?.queries?.[queryIndex]?.fields?.stream_type;
    const crossLinking = isCrossLinkingEnabledForStream(store.state.zoConfig, streamType);
    if (
      !supportsResultSchema(streamType) ||
      !(crossLinking || needWhere) ||
      !query ||
      panelSchema.value?.queryType === "promql"
    ) {
      applyDrilldownSchema(EMPTY_SCHEMA);
      return;
    }
    // Keyed by the cross-linking flag too, so a WHERE-only result never hides links later.
    const cacheKey = `${crossLinking}:${query}`;
    const cached = schemaCache.get(cacheKey);
    if (cached) {
      applyDrilldownSchema(cached);
      return;
    }
    const inFlight = schemaInFlight.get(cacheKey);
    if (inFlight) return inFlight;
    const fetchPromise = (async () => {
      try {
        const response = await searchService.result_schema(
          {
            org_identifier: store.state.selectedOrganization.identifier,
            query: {
              query: {
                sql: store.state.zoConfig.sql_base64_enabled ? b64EncodeUnicode(query) : query,
                query_fn: null,
                start_time: (Date.now() - 3600000) * 1000,
                end_time: Date.now() * 1000,
                size: -1,
                streaming_output: false,
                streaming_id: null,
              },
              ...(store.state.zoConfig.sql_base64_enabled ? { encoding: "base64" } : {}),
            },
            page_type: "dashboards",
            is_streaming: false,
            cross_linking: crossLinking,
          },
          "dashboards",
        );
        const schema: DrilldownSchema = {
          crossLinks: (crossLinking && response.data?.cross_links) || {
            stream_links: [],
            org_links: [],
          },
          baseWhere: response.data?.where_clause ?? "",
          whereByStream: response.data?.where_by_stream ?? {},
        };
        schemaCache.set(cacheKey, schema);
        applyDrilldownSchema(schema);
      } catch {
        applyDrilldownSchema(EMPTY_SCHEMA, true);
      } finally {
        schemaInFlight.delete(cacheKey);
      }
    })();
    schemaInFlight.set(cacheKey, fetchPromise);
    return fetchPromise;
  };

  // Any executed query changed → drop the whole cache (do NOT fetch; that was the per-panel
  // fan-out on every dashboard refresh). The next drilldown interaction refetches per query.
  watch(
    () => (metadata.value?.queries ?? panelSchema.value?.queries ?? []).map((q: any) => q?.query),
    () => {
      resetDrilldownSchema();
    },
    { deep: true },
  );

  /** Empties the point rows, and drops a lookup still running for an earlier point. */
  const clearPointExplore = () => {
    pointRequest += 1;
    pointExplore.value = null;
  };

  /** Fills the right-click menu's point rows; true when one shows, though a fast correlation miss
   * can still clear it afterwards. */
  const explorePoint = async (params: any): Promise<boolean> => {
    // Only a series item is a data point; an annotation marker or empty space has none.
    if (!params || (params.componentType ?? "series") !== "series") {
      clearPointExplore();
      return false;
    }
    return (await preparePointExplore(params)) && !!pointExplore.value;
  };

  /** Whether a right-click on a metric value can list any point row. A value has no group-by, so this
   * is known before any lookup, and the browser keeps its own menu where ours would be empty. */
  const metricPointHasRows = (params: any): boolean => {
    const schema = panelSchema.value;
    if (
      !allowPointExplore?.value ||
      !pointFamily(schema?.type, pointTimeAxis(), schema?.queryType)
    ) {
      return false;
    }
    const fields = schema?.queries?.[pointQueryIndex(params) ?? 0]?.fields;
    const input = {
      queryType: schema?.queryType,
      streamType: fields?.stream_type || "logs",
      stream: fields?.stream ?? "",
      filters: [],
      hasGroupValues: false,
      correlationEnabled: correlationEnabled(),
      isLocked: licenseLocks.isLocked,
    };
    return (
      logsAvailability(input).kind !== "blocked" ||
      tracesAvailability(input).kind !== "blocked" ||
      metricsAvailability(input).kind !== "blocked"
    );
  };

  return {
    drilldownArray,
    drilldownMenuOpen,
    crossLinksData,
    pointExplore,
    explorePoint,
    metricPointHasRows,
    clearPointExplore,
    onChartClick,
    openDrilldown,
    drilldownLockedReason,
    hidePopupsAndOverlays,
    parser,
    interval,
    drilldownColumnAliases,
    drilldownAllColumns,
    // Per-column drilldown target, join-aware: the row's own query first, then any query.
    getCellDrilldownField: (queryIndex: number, alias: string) =>
      cellDrilldownByQuery.value.get(queryIndex)?.get(alias) ??
      cellDrilldownFields.value.get(alias),
    panelBaseWhere,
    panelWhereByStream,
    ensureDrilldownSchema,
  };
}

const HAS_WHERE = /\bwhere\b/i;

const SIGNAL_PAGES = new Set(["logs", "metrics", "traces"]);

/** License key of a drilldown URL that opens this app's logs, metrics or traces page; null for any other URL. */
function inAppSignalFeature(url: unknown): string | null {
  if (typeof url !== "string" || !url) return null;
  let target: URL;
  try {
    target = new URL(url, window.location.origin);
  } catch {
    return null;
  }
  if (target.origin !== window.location.origin) return null;
  const page = target.pathname.split("/").find((segment) => SIGNAL_PAGES.has(segment));
  if (!page) return null;
  return streamTypeFeature(page === "logs" ? target.searchParams.get("stream_type") : page);
}
