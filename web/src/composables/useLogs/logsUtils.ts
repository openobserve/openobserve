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

import { isOffsetOnlyLimit } from "@/utils/logs/sqlOffset";
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import { b64EncodeUnicode, useLocalLogFilterField } from "@/utils/zincutils";
import { canvasFont } from "@/utils/fonts";
import { featureState } from "@/utils/featureGate";

import {
  encodeVisualizationConfig,
  getVisualizationConfig,
  encodeBuildConfig,
  getBuildConfig,
} from "@/composables/useLogs/logsVisualization";

import { searchState } from "@/composables/useLogs/searchState";
import { encodeFtScan } from "@/utils/logs/freeTextScan";
import {
  formatDrillDownBaseline,
  formatDrillDownCustom,
  formatDrillDownSelection,
} from "@/utils/logs/drillDownUrl";
import { Parser } from "@openobserve/node-sql-parser/build/datafusionsql";
import { queryClient } from "@/composables/query/queryClient";
import { queryFunctionsQuery } from "@/services/query_functions.queries";
import type { ServerQueryFunction } from "@/services/query_functions";
import { TimestampRange, ParsedSQLResult, TimePeriodUnit } from "@/ts/interfaces";
import { TIME_MULTIPLIERS } from "@/utils/logs/constants";
import { toast } from "@/lib/feedback/Toast/useToast";
import type { TranslateFn } from "@/types/i18n";
import { maxParenDepth, SQL_PARSE_MAX_DEPTH } from "@/utils/query/sqlComplexity";
import { maskedSpanEnd, stripCommentLines } from "@/utils/query/sqlComments";
import type { PersistSurface } from "@/composables/useLogs/useAutoRun";
import {
  DEFAULT_ROWS_PER_PAGE,
  VIEW_STATE_PARAMS,
  bindLogsUrlRouter,
  currentLogsQuery,
  encodeColumns,
  shownEntryFor,
  shownSearch,
  urlWriteMode,
  writeLogsUrl,
  type LogsUrlMode,
  type ShownEntry,
  type ShownInputs,
} from "@/composables/useLogs/useLogsUrl";
import { activePermalink, columnsFromUrl } from "@/composables/useLogs/useLogPermalink";
import { resolveCalendarPeriod } from "@/utils/dashboard/calendarPeriods";
import { columnName } from "@/components/common/fieldPanel/activeFilterValues";
import { copyAnomalyLinkParams } from "@/utils/alerts/anomalyLinkParams";
import { LOGS_FIELD_COL_MAX_WIDTH } from "@/utils/logs/logsTableLayout";

interface SQLColumn {
  expr?: {
    type: string;
    // aggr_func nodes name the function directly; function nodes hold its dotted path
    name?: string | { name?: { value?: string }[] };
  };
  as?: string;
}

/**
 * Recursively removes all WHERE conditions that reference `fieldName` from the
 * given AST node.  Works with AND / OR chains of any depth.
 *
 * The DataFusion SQL parser stores column references as:
 *   { type: "column_ref", column: { expr: { type: "...", value: "fieldName" } } }
 * rather than a plain string, so we extract the name via `col?.expr?.value`.
 *
 * Returns `null` when the entire sub-tree has been removed (caller should treat
 * a `null` WHERE as "no WHERE clause").
 */
export const removeFieldFromWhereAST = (whereNode: any, fieldName: string): any => {
  if (!whereNode) return null;

  const operator = whereNode.operator?.toUpperCase();

  if (operator === "AND" || operator === "OR") {
    const newLeft = removeFieldFromWhereAST(whereNode.left, fieldName);
    const newRight = removeFieldFromWhereAST(whereNode.right, fieldName);
    if (newLeft === null && newRight === null) return null;
    if (newLeft === null) return newRight;
    if (newRight === null) return newLeft;
    return { ...whereNode, left: newLeft, right: newRight };
  }

  if (whereNode.left?.type === "column_ref") {
    const col = whereNode.left.column;
    const colName =
      typeof col === "string"
        ? col.replace(/^"|"$/g, "")
        : col?.expr?.value != null
          ? String(col.expr.value)
          : null;
    if (colName === fieldName) return null;
  }

  return whereNode;
};

interface QueryBranch {
  where?: unknown;
  _next?: QueryBranch | null;
}

export const hasWhereInAnyBranch = (branch: QueryBranch | null | undefined): boolean =>
  !!branch && (!!branch.where || hasWhereInAnyBranch(branch._next));

/** Drops `fieldName`'s conditions from the WHERE of every UNION branch. */
export const removeFieldFromQueryAST = <T extends QueryBranch>(
  branch: T,
  fieldName: string,
): T => ({
  ...branch,
  where: removeFieldFromWhereAST(branch.where, fieldName),
  ...(branch._next && { _next: removeFieldFromQueryAST(branch._next, fieldName) }),
});

interface WhereTree {
  operator?: string;
  left?: WhereTree & { type?: string; column?: unknown };
  right?: WhereTree;
}

const whereNodeColumn = (node: WhereTree): string | null =>
  node.left?.type === "column_ref" ? columnName(node.left.column) : null;

const whereMentionsField = (node: WhereTree | null | undefined, fieldName: string): boolean => {
  if (!node) return false;
  const operator = node.operator?.toUpperCase();
  if (operator === "AND" || operator === "OR") {
    return whereMentionsField(node.left, fieldName) || whereMentionsField(node.right, fieldName);
  }
  return whereNodeColumn(node) === fieldName;
};

/** The WHERE tree without `fieldName`'s conditions, an OR holding one dropped whole, so a values query is never narrowed by the rest of that OR. */
export const relaxFieldInWhereAST = <T extends WhereTree>(
  whereNode: T | null | undefined,
  fieldName: string,
): T | null => {
  if (!whereNode) return null;
  const operator = whereNode.operator?.toUpperCase();
  if (operator === "OR") return whereMentionsField(whereNode, fieldName) ? null : whereNode;
  if (operator === "AND") {
    const left = relaxFieldInWhereAST(whereNode.left, fieldName);
    const right = relaxFieldInWhereAST(whereNode.right, fieldName);
    if (left === null) return right as T | null;
    if (right === null) return left as T;
    return { ...whereNode, left, right };
  }
  return whereNodeColumn(whereNode) === fieldName ? null : whereNode;
};

const aggregateNamesByCatalog = new WeakMap<ServerQueryFunction[], Set<string>>();

// The parser types only a few aggregates as aggr_func; the rest are plain function nodes.
const isAggregateColumn = (column: SQLColumn, aggregates: Set<string>): boolean => {
  const expr = column?.expr;
  if (expr?.type === "aggr_func") return true;
  if (expr?.type !== "function" || typeof expr.name !== "object") return false;
  const name = expr.name.name?.at(-1)?.value;
  return typeof name === "string" && aggregates.has(name.toLowerCase());
};

// node-sql-parser CTE entry: a named WITH clause whose statement is another AST node
export interface ParsedSQLWithClause {
  name?: unknown;
  stmt?: ExtendedParsedSQLResult | Record<string, unknown>;
  [key: string]: unknown;
}

// node-sql-parser AST extras not covered by ParsedSQLResult (union chains, CTEs)
export type ExtendedParsedSQLResult = ParsedSQLResult & {
  // union chains continue recursively in the same shape
  _next?: ExtendedParsedSQLResult | null;
  set_op?: string;
  with?: ParsedSQLWithClause[] | null;
};

const UNION_BY_NAME = /union\b(?:\s+(?:all|distinct)\b)?(\s+by\s+name\b)?/iy;

// Strips top-level `BY NAME` so node-sql-parser can parse the query, recording which UNION links carried it.
const stripUnionByName = (sql: string): { sql: string; byNameByStmt: boolean[][] } => {
  const byNameByStmt: boolean[][] = [[]];
  let out = "";
  let depth = 0;
  let last = 0;
  for (let i = 0; i < sql.length; i++) {
    const span = maskedSpanEnd(sql, i);
    if (span !== null) {
      i = span - 1;
      continue;
    }
    const ch = sql[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0 && ch === ";") {
      byNameByStmt.push([]);
    } else if (depth === 0 && !/\w/.test(sql[i - 1] ?? " ")) {
      UNION_BY_NAME.lastIndex = i;
      const m = UNION_BY_NAME.exec(sql);
      if (!m) continue;
      const suffix = m[1];
      byNameByStmt[byNameByStmt.length - 1].push(Boolean(suffix));
      if (suffix) {
        const suffixEnd = i + m[0].length;
        out += sql.slice(last, suffixEnd - suffix.length);
        last = suffixEnd;
      }
      i += m[0].length - 1;
    }
  }
  return { sql: last === 0 ? sql : out + sql.slice(last), byNameByStmt };
};

// Reattaches `by name` to each recorded UNION link so `sqlify` emits it back.
const restoreUnionByName = (
  parsed: ExtendedParsedSQLResult,
  byNameByStmt: boolean[][],
): ExtendedParsedSQLResult => {
  if (!byNameByStmt.some((ops) => ops.some(Boolean))) return parsed;
  const stmts = Array.isArray(parsed) ? parsed : [parsed];
  stmts.forEach((stmt, stmtIndex) => {
    const ops = byNameByStmt[stmtIndex];
    if (!ops?.length) return;
    let node: ExtendedParsedSQLResult | null | undefined = stmt;
    for (let i = 0; node?.set_op && i < ops.length; i++) {
      if (ops[i]) node.set_op = `${node.set_op} by name`;
      node = node._next;
    }
  });
  return parsed;
};

export const logsUtils = () => {
  const { searchObj } = searchState();
  let parser: Parser | null = new Parser();
  const router = useRouter();
  bindLogsUrlRouter(router);
  const store = useStore();
  const timestampColumnName = store.state.zoConfig.timestamp_column;

  const DEFAULT_PARSED_RESULT: ParsedSQLResult = {
    columns: [],
    from: [],
    orderby: null,
    limit: null,
    groupby: null,
    where: null,
  } as const;

  /**
   * Parses a SQL query string into a structured AST (Abstract Syntax Tree) object.
   *
   * Removes comment lines (starting with '--') before parsing with the DataFusion
   * SQL parser.
   *
   * @param queryString - The SQL query string to parse. If empty or not provided,
   *                      it will use the query from searchObj.data.query
   * @returns A ParsedSQLResult object containing structured SQL components:
   *          - columns: Array of selected columns
   *          - from: Array of tables/sources
   *          - orderby: ORDER BY clauses (null if none)
   *          - limit: LIMIT clause (null if none)
   *          - groupby: GROUP BY clauses (null if none)
   *          - where: WHERE conditions (null if none)
   */
  const fnParsedSQL = (queryString: string = ""): ExtendedParsedSQLResult => {
    try {
      const finalQueryString: string = queryString || searchObj.data.query;
      const filteredQuery: string = stripCommentLines(finalQueryString);

      if (maxParenDepth(filteredQuery) > SQL_PARSE_MAX_DEPTH) {
        return DEFAULT_PARSED_RESULT;
      }

      const { sql: parseable, byNameByStmt } = stripUnionByName(filteredQuery);
      const parsedQuery: ExtendedParsedSQLResult | null = parser?.astify(
        parseable,
      ) as unknown as ExtendedParsedSQLResult;
      return parsedQuery ? restoreUnionByName(parsedQuery, byNameByStmt) : DEFAULT_PARSED_RESULT;

      // return convertPostgreToMySql(parser.astify(filteredQuery));
    } catch {
      return DEFAULT_PARSED_RESULT;
    }
  };

  /**
   * Converts a parsed SQL AST object back into a SQL query string.
   *
   * @param parsedObj - The parsed SQL object to convert back to string.
   *                    Can be a ParsedSQLResult interface or any AST object
   *                    from the SQL parser
   * @returns A SQL query string representation of the parsed object.
   *          Returns empty string if parsing fails or input is invalid
   */
  const fnUnparsedSQL = (parsedObj: ParsedSQLResult | any): string => {
    try {
      const sql: string | undefined = parser?.sqlify(parsedObj);
      return sql || "";
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.info(`Error while unparsing SQL : ${errorMessage}`);
      return "";
    }
  };

  /**
   * Extracts timestamp range based on a relative time period string.
   *
   * Parses a time period string (e.g., "5m", "2h", "1d") and returns a range from
   * the calculated past time to now. Supports s/m/h/d/w/M, with special handling
   * for months to account for variable month lengths.
   *
   * @param period - Time period string ending with unit (s/m/h/d/w/M)
   *                 Examples: "30s", "5m", "2h", "1d", "1w", "1M"
   * @returns Object containing 'from' and 'to' timestamps in milliseconds,
   *          or undefined if the period format is invalid
   */
  const extractTimestamps = (period: string): TimestampRange | undefined => {
    if (!period || typeof period !== "string") {
      console.error("Invalid period: must be a non-empty string");
      return undefined;
    }

    const calendar = resolveCalendarPeriod(period);
    if (calendar) return { from: calendar.startTime / 1000, to: calendar.endTime / 1000 };

    const currentTime = new Date();
    const toTimestamp = currentTime.getTime();
    const unit = period.slice(-1) as TimePeriodUnit;
    const value = parseInt(period.slice(0, -1), 10);

    // Validate parsed value
    if (isNaN(value) || value <= 0) {
      console.error(
        `Invalid period value: "${period}". Must be a positive number followed by unit (s/m/h/d/w/M)`,
      );
      return undefined;
    }

    let fromTimestamp: number;

    // Handle month calculation separately due to variable month lengths
    if (unit === "M") {
      const monthsToSubtract = value;
      const fromDate = new Date(currentTime);
      fromDate.setMonth(fromDate.getMonth() - monthsToSubtract);
      fromTimestamp = fromDate.getTime();
    } else if (unit in TIME_MULTIPLIERS) {
      // Handle standard time units
      const multiplier = TIME_MULTIPLIERS[unit];
      fromTimestamp = toTimestamp - value * multiplier;
    } else {
      console.error(`Invalid period unit: "${unit}". Supported units: s, m, h, d, w, M`);
      return undefined;
    }

    return {
      from: fromTimestamp,
      to: toTimestamp,
    };
  };

  /**
   * Determines if a SQL query contains aggregation functions or GROUP BY clauses.
   *
   * Checks the parsed column expressions for aggregation functions and the raw
   * query string for GROUP BY.
   *
   * @param columns - Array of parsed SQL column objects from the query AST
   * @returns true if aggregation is detected, false otherwise
   */
  // Aggregate names from the server's function catalog, which the logs search loads before it runs.
  const catalogAggregates = (): Set<string> => {
    const org = store.state.selectedOrganization?.identifier;
    const catalog = org
      ? queryClient.getQueryData<ServerQueryFunction[]>(queryFunctionsQuery(org).queryKey)
      : undefined;
    if (!Array.isArray(catalog)) return new Set();
    let names = aggregateNamesByCatalog.get(catalog);
    if (!names) {
      names = new Set(
        catalog.filter((f) => f?.kind === "aggregate").map((f) => String(f.name).toLowerCase()),
      );
      aggregateNamesByCatalog.set(catalog, names);
    }
    return names;
  };

  const hasAggregation = (columns: SQLColumn[]): boolean => {
    // Check for aggregation functions in column expressions
    if (columns && Array.isArray(columns)) {
      const aggregates = catalogAggregates();
      if (columns.some((column) => isAggregateColumn(column, aggregates))) {
        return true;
      }
    }

    // Check for GROUP BY clause in the raw query string
    const currentQuery = searchObj?.data?.query || "";
    if (currentQuery.toLowerCase().includes("group by")) {
      return true;
    }

    return false;
  };

  // The parser attaches a set operation's trailing LIMIT to its last branch.
  const getOuterLimit = (parsedSQL: ExtendedParsedSQLResult | null = null) => {
    // A trailing ";" makes the parser return an array of statements.
    let node = Array.isArray(parsedSQL) ? parsedSQL[parsedSQL.length - 1] : parsedSQL;
    while (node?._next) node = node._next;
    return node?.limit ?? null;
  };

  /** True when the outermost query has a LIMIT or OFFSET, so the server ignores `from` and `size`. */
  const isLimitQuery = (parsedSQL: ExtendedParsedSQLResult | null = null): boolean => {
    const limit = getOuterLimit(parsedSQL);
    return Boolean(limit?.value && Array.isArray(limit.value) && limit.value.length > 0);
  };

  /** The rows a query with its own LIMIT or OFFSET returns; -1 is the server's default limit. */
  const getSqlPageSize = (parsedSQL: ExtendedParsedSQLResult | null = null): number => {
    const limit: any = getOuterLimit(parsedSQL);
    return isOffsetOnlyLimit(limit) ? -1 : limit?.value?.[0]?.value;
  };

  /**
   * Determines if a parsed SQL query contains a DISTINCT clause.
   *
   * @param parsedSQL - The parsed SQL AST object (typically from fnParsedSQL)
   * @returns true if DISTINCT clause is present, false otherwise
   */
  const isDistinctQuery = (parsedSQL: ParsedSQLResult | any = null): boolean => {
    return parsedSQL?.distinct?.type === "DISTINCT";
  };

  /**
   * Determines if a parsed SQL query contains WITH clauses (Common Table Expressions).
   *
   * @param parsedSQL - The parsed SQL AST object (typically from fnParsedSQL)
   * @returns true if WITH clauses are present, false otherwise
   */
  const isWithQuery = (parsedSQL: ParsedSQLResult | any = null): boolean => {
    return Boolean(parsedSQL?.with && Array.isArray(parsedSQL.with) && parsedSQL.with.length > 0);
  };

  /**
   * Adds a trace ID to the search request trace-ID collection, skipping duplicates.
   *
   * @param traceId - The unique trace identifier to add to the collection.
   *                  Must be a non-empty string representing a valid trace ID
   * @returns void - No return value, modifies searchObj state directly
   */
  const addTraceId = (traceId: string): void => {
    // Validate input parameter
    if (!traceId || typeof traceId !== "string") {
      console.error("addTraceId: traceId must be a non-empty string");
      return;
    }

    // Determine target array based on communication method
    const targetTraceIds = searchObj.data.searchRequestTraceIds;

    // Early return if trace ID already exists (prevent duplicates)
    if (targetTraceIds.includes(traceId)) {
      return;
    }

    // Add trace ID to the appropriate collection
    targetTraceIds.push(traceId);
  };

  /**
   * Removes a trace ID from the search request trace-ID collection.
   *
   * @param traceId - The unique trace identifier to remove from the collection.
   *                  Must be a string representing the trace ID to be removed
   * @returns void - No return value, modifies searchObj state directly
   */
  const removeTraceId = (traceId: string): void => {
    // Validate input parameter
    if (!traceId || typeof traceId !== "string") {
      console.error("removeTraceId: traceId must be a non-empty string");
      return;
    }
    // Remove trace ID from HTTP request trace IDs array
    searchObj.data.searchRequestTraceIds = searchObj.data.searchRequestTraceIds.filter(
      (existingTraceId: string) => existingTraceId !== traceId,
    );
  };

  const shouldAddFunctionToSearch = () => {
    return searchObj.data.tempFunctionContent != "" && searchObj.meta.showTransformEditor;
  };

  const addTransformToQuery = (queryReq: any) => {
    if (shouldAddFunctionToSearch()) {
      queryReq.query["query_fn"] = b64EncodeUnicode(searchObj.data.tempFunctionContent) || "";
    }
  };

  /**
   * Helper function to calculate width of the column based on its content(from first 5 rows)
   * @param context - Canvas Context to calculate width of column using its content
   * @param field - Field name for which width needs to be calculated
   * @returns - Width of the column
   */
  const getColumnWidth = (context: any, field: string) => {
    // Font of table header — must match what actually renders, or the measured
    // width is wrong and cells truncate/overflow. Rem, not px: this text is
    // painted by the DOM (SearchResult.vue sets log cells to var(--text-xs) /
    // var(--font-mono)), so it scales with the root font-size and the
    // measurement has to scale with it. The px exemptions on the dashboard's
    // canvas measurements are the opposite case — those measure text ECharts
    // paints at a fixed numeric fontSize.
    context.font = canvasFont("0.875rem", "sans", "bold");
    let max = context.measureText(field).width + 16;

    // Font of the table content
    context.font = canvasFont("0.75rem", "mono");
    let width = 0;
    try {
      for (let i = 0; i < 5; i++) {
        if (searchObj.data.queryResults.hits?.[i]?.[field]) {
          width = context.measureText(searchObj.data.queryResults.hits[i][field]).width;

          if (width > max) max = width;
        }
      }
    } catch (err) {
      console.log("Error while calculation column width");
    }

    max += 24; // 24px padding

    if (max > LOGS_FIELD_COL_MAX_WIDTH) return LOGS_FIELD_COL_MAX_WIDTH;

    if (max < 150) return 150;

    return max;
  };

  const showCancelSearchNotification = (t: TranslateFn) => {
    toast({
      variant: "info",
      message: t("toastMessages.useLogs.runningQueryCancelledSuccessfully"),
    });
  };

  const activeUrlSurface = (): PersistSurface => {
    const mode = searchObj.meta.logsVisualizeToggle;
    return mode === "patterns" || mode === "visualize" || mode === "build" ? mode : "logs";
  };

  const liveSelectedStreams = (): string[] => {
    const selectedStream = searchObj.data.stream.selectedStream as unknown;
    if (Array.isArray(selectedStream)) return selectedStream.map(String);
    if (selectedStream && typeof selectedStream === "object" && "value" in selectedStream) {
      return [String((selectedStream as { value: string }).value)];
    }
    return typeof selectedStream === "string" && selectedStream ? [selectedStream] : [];
  };

  const liveFunctionContent = (): string | null =>
    searchObj.data.transformType === "function" && searchObj.data.tempFunctionContent !== ""
      ? searchObj.data.tempFunctionContent.trim()
      : null;

  const liveInputs = (): ShownInputs => ({
    streams: liveSelectedStreams(),
    streamType: searchObj.data.stream.streamType,
    query: String(searchObj.data.query ?? "").trim(),
    sqlMode: !!searchObj.meta.sqlMode,
    functionContent: liveFunctionContent(),
    quickMode: !!searchObj.meta.quickMode,
    regions: [...(searchObj.meta?.regions ?? [])],
    clusters: [...(searchObj.meta?.clusters ?? [])],
    definedSchemas: searchObj.meta.useUserDefinedSchemas,
    freeTextScan: searchObj.meta.freeTextScan,
  });

  const isAutoRefreshOn = () => Number(searchObj.meta.refreshInterval ?? 0) > 0;

  const writeShownTime = (
    query: any,
    shown: ShownEntry | null,
    isShareLink: boolean,
    livePeriod: boolean,
  ) => {
    const date = searchObj.data.datetime;
    if (!shown) {
      if (date.type === "relative" && (!isShareLink || livePeriod))
        query["period"] = date.relativeTimePeriod;
      else if (date.type === "relative" || date.type === "absolute") {
        query["from"] = date.startTime;
        query["to"] = date.endTime;
      }
      return;
    }
    if (isShareLink && shown.bounds && !(livePeriod && shown.period.type === "relative")) {
      query["from"] = shown.bounds.start_time;
      query["to"] = shown.bounds.end_time;
    } else if (shown.period.type === "relative" && (!isShareLink || livePeriod)) {
      query["period"] = shown.period.period;
    } else if (shown.period.type === "absolute") {
      query["from"] = shown.period.startUs;
      query["to"] = shown.period.endUs;
    } else {
      query["from"] = date.startTime;
      query["to"] = date.endTime;
    }
  };

  const writeGridViewState = (query: any, inputs: ShownInputs) => {
    const timestampColumn = store.state.zoConfig?.timestamp_column || "_timestamp";
    if (!inputs.sqlMode && !searchObj.meta.isFtsDefaultColumn) {
      const fields = (searchObj.data.stream.selectedFields ?? []).filter(
        (field: string) => field !== timestampColumn,
      );
      query["columns"] = encodeColumns(fields);
    }
    const rows = shownSearch.logs?.rows ?? Number(searchObj.meta.resultGrid?.rowsPerPage);
    if (rows && rows !== DEFAULT_ROWS_PER_PAGE) query["rows"] = rows;
    const page = shownSearch.logs?.page ?? 1;
    if (page > 1 && Number(searchObj.meta.refreshInterval ?? 0) === 0) query["page"] = page;
  };

  const writeLineLinkState = (query: any) => {
    const active = activePermalink.value;
    if (!active) return;
    query["log_stream"] = active.link.stream;
    query["log_ts"] = String(active.link.ts);
    if (active.link.id !== undefined) query["log_id"] = active.link.id;
    else if (active.link.fp !== undefined) query["log_fp"] = active.link.fp;
  };

  const generateURLQuery = (
    isShareLink: boolean = false,
    dashboardPanelData: any = null,
    buildPanelData: any = null,
    // false pins a share to the executed bounds (log-line links), even with auto refresh on.
    liveShare: boolean = true,
  ) => {
    const query: any = {};
    // A live share carries the relative period; a frozen window never gets new data.
    const livePeriod = isShareLink && liveShare && isAutoRefreshOn();
    const shown = shownEntryFor(activeUrlSurface());
    const inputs = shown?.inputs ?? liveInputs();

    if (inputs.streamType) {
      query["stream_type"] = inputs.streamType;
    }
    query["stream"] = inputs.streams.join(",");

    writeShownTime(query, shown, isShareLink, livePeriod);
    // A calendar period resolves to a different day in another timezone.
    if (isShareLink && query["period"] && livePeriod && store.state.timezone)
      query["timezone"] = store.state.timezone;

    const shownType = shown ? shown.period.type : searchObj.data.datetime.type;
    // A fixed range shared with refresh on would re-run the same past window forever.
    query["refresh"] =
      isShareLink && isAutoRefreshOn() && (shownType !== "relative" || !liveShare)
        ? 0
        : searchObj.meta.refreshInterval;

    if (inputs.query) {
      query["sql_mode"] = inputs.sqlMode;
      query["query"] = b64EncodeUnicode(inputs.query);
      const ftScan = encodeFtScan(inputs.freeTextScan);
      if (ftScan) query["ft_scan"] = ftScan;
    }

    query["fn_editor"] = shown
      ? !!shown.inputs.functionContent
      : searchObj.meta.showTransformEditor;
    const functionContent = shown ? shown.inputs.functionContent : liveFunctionContent();
    if (functionContent) {
      query["functionContent"] = b64EncodeUnicode(functionContent);
    }

    // TODO : Add type in query params for all types
    if (searchObj.meta.pageType !== "logs") {
      query["type"] = searchObj.meta.pageType;
    }

    query["defined_schemas"] = inputs.definedSchemas;
    query["org_identifier"] = store.state.selectedOrganization.identifier;
    query["quick_mode"] = inputs.quickMode;
    query["show_histogram"] = searchObj.meta.showHistogram;

    const superCluster =
      store.state.zoConfig?.super_cluster_enabled &&
      featureState(store.state.zoConfig?.features, "super_cluster") !== "locked";
    if (superCluster && inputs.regions.length) {
      query["regions"] = inputs.regions.join(",");
    }

    if (superCluster && inputs.clusters.length) {
      query["clusters"] = inputs.clusters.join(",");
    }

    if (searchObj.meta.logsVisualizeToggle) {
      query["logs_visualize_toggle"] = searchObj.meta.logsVisualizeToggle;
    }

    // The checked filter set; none checked means every field, so the param is dropped.
    if (
      searchObj.meta.logsVisualizeToggle === "drilldown" &&
      searchObj.meta.drillDownDimensions?.length
    ) {
      query["drilldown_dims"] = searchObj.meta.drillDownDimensions
        .map(encodeURIComponent)
        .join(",");
    }

    if (searchObj.meta.logsVisualizeToggle === "drilldown") {
      if (searchObj.meta.drillDownSelection) {
        query["drilldown_sel"] = formatDrillDownSelection(searchObj.meta.drillDownSelection);
      }
      // A window or box replaces the preset, so a link must not reopen the preset once the window drops out of range.
      const manualSelection =
        !!searchObj.meta.drillDownSelection || !!searchObj.meta.drillDownCustomSelection;
      if (searchObj.meta.drillDownPreset && !manualSelection)
        query["drilldown_preset"] = searchObj.meta.drillDownPreset;
      if (searchObj.meta.drillDownCustomSelection)
        query["drilldown_custom"] = formatDrillDownCustom(searchObj.meta.drillDownCustomSelection);
      const baseline = formatDrillDownBaseline(
        searchObj.meta.drillDownBaselineMode,
        searchObj.meta.drillDownSelection,
      );
      if (baseline) query["drilldown_baseline"] = baseline;
    }

    // Preserve visualization data in URL
    // - If in visualize mode and panel data is provided, encode the dashboardPanelData
    if (searchObj.meta.logsVisualizeToggle === "visualize" && dashboardPanelData) {
      const visualizationData = getVisualizationConfig(dashboardPanelData);
      if (visualizationData) {
        const encoded = encodeVisualizationConfig(visualizationData);
        if (encoded) {
          query["visualization_data"] = encoded;
        }
      }
    } else {
      // else preserve existing visualization data from the current URL
      const existingEncodedConfig = router.currentRoute.value?.query?.visualization_data as
        string | undefined;
      if (existingEncodedConfig) {
        query["visualization_data"] = existingEncodedConfig;
      }
    }

    // Preserve build data in URL
    // - If in build mode and build panel data is provided, encode the buildPanelData
    if (searchObj.meta.logsVisualizeToggle === "build" && buildPanelData) {
      const buildData = getBuildConfig(buildPanelData);
      if (buildData) {
        const encoded = encodeBuildConfig(buildData);
        if (encoded) {
          query["build_data"] = encoded;
        }
      }
    } else {
      // else preserve existing build data from the current URL
      const existingEncodedBuildConfig = router.currentRoute.value?.query?.build_data as
        string | undefined;
      if (existingEncodedBuildConfig) {
        query["build_data"] = existingEncodedBuildConfig;
      }
    }

    writeGridViewState(query, inputs);
    if (!isShareLink) writeLineLinkState(query);
    copyAnomalyLinkParams(router.currentRoute.value?.query, query);

    return query;
  };

  const isLogsRoute = () => router?.currentRoute.value?.name === "logs";

  const dropTransientType = (query: any) => {
    if (
      query.type === "search_history_re_apply" ||
      query.type === "search_scheduler" ||
      query.type === "rca_evidence_query"
    ) {
      delete query.type;
    }
  };

  const updateUrlQueryParams = (
    dashboardPanelData: any = null,
    buildPanelData: any = null,
    mode: LogsUrlMode | "auto" = "auto",
  ) => {
    if (!isLogsRoute()) return;
    const query = generateURLQuery(false, dashboardPanelData, buildPanelData);
    dropTransientType(query);
    const writeMode = mode === "auto" ? urlWriteMode(currentLogsQuery(), query) : mode;
    return writeLogsUrl(writeMode, query);
  };

  const patchUrlViewState = (dashboardPanelData: any = null, buildPanelData: any = null) => {
    if (!isLogsRoute()) return;
    const next = generateURLQuery(false, dashboardPanelData, buildPanelData);
    const query: any = { ...currentLogsQuery() };
    dropTransientType(query);
    for (const key of VIEW_STATE_PARAMS) {
      if (key in next) query[key] = next[key];
      else delete query[key];
    }
    return writeLogsUrl("replace", query);
  };

  const isNonAggregatedSQLMode = (searchObj: any, parsedSQL: any) => {
    return !(
      searchObj.meta.sqlMode &&
      (isLimitQuery(parsedSQL) ||
        isDistinctQuery(parsedSQL) ||
        isWithQuery(parsedSQL) ||
        !searchObj.data.queryResults.is_histogram_eligible)
    );
  };

  const updatedLocalLogFilterField = (): void => {
    // Don't persist a system-picked FTS default column. It is recomputed from
    // search results each time, so persisting it would leak a stale auto-pick
    // (e.g. "body") back into later searches and SQL mode as if the user had
    // chosen it. Only genuine user actions (pin/reorder/remove) clear this flag
    // and reach persistence.
    if (searchObj.meta?.isFtsDefaultColumn) {
      return;
    }
    if (columnsFromUrl.value) return;
    const identifier: string = searchObj.organizationIdentifier || "default";
    const selectedFields: any =
      useLocalLogFilterField()?.value != null ? useLocalLogFilterField()?.value : {};
    const stream = searchObj.data.stream.selectedStream.sort().join("_");
    selectedFields[`${identifier}_${stream}`] = searchObj.data.stream.selectedFields.filter(
      (_field) => _field !== (store?.state?.zoConfig?.timestamp_column || "_timestamp"),
    );
    useLocalLogFilterField(selectedFields);
  };

  function isTimestampASC(orderby: any) {
    if (orderby) {
      for (const order of orderby) {
        if (order.expr && order.expr.column === store.state.zoConfig.timestamp_column) {
          if (order.type && order.type === "ASC") {
            return true;
          }
        }
      }
    }
    return false;
  }

  // Reject a query that aliases a column as the reserved timestamp column.
  // A regex over the `AS <ts>` forms is enough and, unlike astify(), stays cheap
  // on large nested queries (parsing per visible panel froze the dashboard).
  const checkTimestampAlias = (query: string): boolean => {
    const tsCol = timestampColumnName ?? store.state.zoConfig.timestamp_column ?? "_timestamp";

    // A query that never mentions the timestamp column cannot alias it.
    if (!query || !query.toLowerCase().includes(tsCol.toLowerCase())) {
      return true;
    }

    const escapedTimestamp = tsCol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

    const aliasPatterns = [
      new RegExp(`\\bas\\s*'${escapedTimestamp}'`, "i"), // AS '_timestamp'
      new RegExp(`\\bas\\s*"${escapedTimestamp}"`, "i"), // AS "_timestamp"
      new RegExp(`\\bas\\s*\`${escapedTimestamp}\``, "i"), // AS `_timestamp`
      new RegExp(`\\bas\\s+${escapedTimestamp}\\b`, "i"), // AS _timestamp (unquoted)
    ];

    return !aliasPatterns.some((p) => p.test(query));
  };

  return {
    fnParsedSQL,
    fnUnparsedSQL,
    extractTimestamps,
    hasAggregation,
    isLimitQuery,
    getSqlPageSize,
    isDistinctQuery,
    isWithQuery,
    addTraceId,
    removeTraceId,
    shouldAddFunctionToSearch,
    addTransformToQuery,
    getColumnWidth,
    showCancelSearchNotification,
    generateURLQuery,
    updateUrlQueryParams,
    patchUrlViewState,
    isNonAggregatedSQLMode,
    updatedLocalLogFilterField,
    isTimestampASC,
    checkTimestampAlias,
  };
};

export default logsUtils;
