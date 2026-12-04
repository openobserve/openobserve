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

import { searchState } from "@/composables/useLogs/searchState";
import { patternsState } from "@/composables/useLogs/usePatterns";
import { logsUtils } from "@/composables/useLogs/logsUtils";
import {
  captureSeverityRequest,
  recordSeverityRequest,
} from "@/composables/useLogs/useLogSeverity";
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import { cloneDeep } from "lodash-es";
import { SearchRequestPayload } from "@/ts/interfaces/query";
import { getConsumableRelativeTime } from "@/utils/date";
import config from "@/aws-exports";
import { featureState } from "@/utils/featureGate";
import { b64EncodeUnicode } from "@/utils/zincutils";
import { quoteSqlIdentifierIfNeeded } from "@/utils/query/sqlIdentifiers";
import { hasLimitClause } from "@/utils/query/nonSqlLimit";
import { getCachedSemanticGroups } from "@/utils/semanticGroupsCache";
import { buildFieldToGroupIdMap } from "@/utils/telemetryCorrelation";
import { Parser as SqlParser } from "@openobserve/node-sql-parser/build/datafusionsql";
import { buildContextualSqlMessage, isParserLimitation } from "@/utils/query/sqlDiagnostics";
import { maxParenDepth, SQL_PARSE_MAX_DEPTH } from "@/utils/query/sqlComplexity";
import { isExplainQuery } from "@/utils/query/sqlUtils";
import { stripSqlComments } from "@/utils/query/sqlComments";
import { raw, type TranslateFn } from "@/types/i18n";
import {
  STREAM_NAME_FIELD,
  referencesStreamName,
  replaceStreamNameRefsInWhere,
} from "@/utils/logs/streamNameColumn";
import {
  pruneInterestingFields,
  selectableInterestingFields,
} from "@/utils/logs/interestingFields";
import {
  appendConjunct,
  isHeldPlan,
  materializeFreeText,
  renderPlan,
  stripCommentLines,
  type FilterPlan,
  type TextSearchTarget,
} from "@/utils/query/freeTextFilter";
import {
  buildFilterContext,
  freeTextDecorations,
  freeTextHighlight,
  isFilterHeld,
  markFreeTextBlocked,
  planStreamsFilter,
  type FilterResolveContext,
} from "@/composables/useLogs/freeTextSearch";
import { closeDrawerForQuery } from "@/composables/useLogs/logsRowNav";

export { appendConjunct, materializeFreeText, planStreamsFilter, type FilterResolveContext };

export const NON_SQL_LIMIT_MESSAGE =
  "LIMIT is not supported without SQL mode. Remove it from the filter.";

// 20001 is a query-error code, the only kind whose error state offers the Run-as card.
const HELD_FILTER_ERROR_CODE = 20001;

const BLOCKED_TARGET: TextSearchTarget = { mode: "blocked", candidates: [] };

export interface MultiStreamFieldContext {
  selectedStreamFields: { name: string; streams?: string[] }[];
  fieldToGroupId: Map<string, string>;
  parse: (sql: string) => any;
  unparse: (ast: any) => string;
}

export interface StreamFilter {
  where: string | null;
  blocked: boolean;
  sqlNodesOnly: string;
  plan: FilterPlan;
}

export type ExclusionReason = "missing_field" | "no_fts";

export interface StreamExclusion {
  stream: string;
  reason: ExclusionReason;
}

export interface FilterFieldError {
  kind: "mismatch" | "missing";
  field: string;
}

export interface ResolvedStreamFilters {
  perStream: Map<string, string>;
  /** The arms whose WHERE differs from the typed filter (a semantic-group field, a _stream_name reference). */
  armRewrites: Map<string, string>;
  excluded: StreamExclusion[];
  errors: FilterFieldError[];
  filterColumns: any[];
  fieldMapping: Map<string, Record<string, string>> | null;
  plan: FilterPlan;
}

export class NonSqlLimitError extends Error {
  constructor() {
    super(NON_SQL_LIMIT_MESSAGE);
    this.name = "NonSqlLimitError";
  }
}

export class HeldFilterError extends Error {
  constructor() {
    super("held filter");
    this.name = "HeldFilterError";
  }
}

// Walk the WHERE clause AST and replace column references whose name matches
// a key in the fieldMapping (original field → stream-specific field).
const replaceColumnRefsInWhere = (node: any, fieldMapping: Record<string, string>): void => {
  if (!node) return;

  if (node.type === "column_ref") {
    const col = node.column;
    const colName: string | null =
      typeof col === "string"
        ? col.replace(/^"|"$/g, "")
        : col?.expr?.value != null
          ? String(col.expr.value)
          : null;
    if (colName !== null && fieldMapping[colName] && fieldMapping[colName] !== colName) {
      const newName = fieldMapping[colName];
      if (typeof col === "string") {
        node.column = `"${newName}"`;
      } else if (col?.expr) {
        col.expr.value = newName;
      }
    }
    return;
  }

  // Recurse into binary expressions (WHERE conditions) and other containers
  replaceColumnRefsInWhere(node.left, fieldMapping);
  replaceColumnRefsInWhere(node.right, fieldMapping);
  replaceColumnRefsInWhere(node.args, fieldMapping);
  if (node.expr) replaceColumnRefsInWhere(node.expr, fieldMapping);
};

const columnName = (column: any): string | null => {
  if (typeof column === "string") return column.replace(/^"|"$/g, "");
  return column?.expr?.value !== null && column?.expr?.value !== undefined
    ? String(column.expr.value)
    : null;
};

const columnRefsOf = (expression: any): any[] => {
  const refs: any[] = [];
  const traverse = (node: any) => {
    if (!node) return;
    if (node.type === "column_ref") {
      refs.push(node);
    } else if (node.type === "binary_expr") {
      traverse(node.left);
      traverse(node.right);
    } else if (node.type === "function" && node.args?.type === "expr_list") {
      node.args.value.forEach((arg: any) => traverse(arg));
    }
  };
  traverse(expression);
  return refs;
};

const extractFilterColumnsOf = (expression: any): any[] =>
  columnRefsOf(expression).map((ref) => ref.column);

const qualifierStream = (ref: any, streams: string[]): string | null =>
  typeof ref?.table === "string" && streams.includes(ref.table) ? ref.table : null;

// NOT and casts nest a column under expr, CASE under cond and result.
const WHERE_CHILD_KEYS = ["left", "right", "expr", "args", "value", "cond", "result"];

// The same walk as nullOtherStreamRefs, so every field it rewrites is also checked.
const qualifiedRefsOf = (node: any, streams: string[], refs: any[] = []): any[] => {
  if (Array.isArray(node)) {
    node.forEach((child) => qualifiedRefsOf(child, streams, refs));
  } else if (node && typeof node === "object") {
    if (node.type === "column_ref") {
      if (qualifierStream(node, streams) !== null) refs.push(node);
    } else {
      WHERE_CHILD_KEYS.forEach((key) => qualifiedRefsOf(node[key], streams, refs));
    }
  }
  return refs;
};

// UNION ALL BY NAME reads a column its stream lacks as NULL, so a field qualified with another stream does too.
const nullOtherStreamRefs = (node: any, stream: string, streams: string[]): any => {
  if (Array.isArray(node)) return node.map((child) => nullOtherStreamRefs(child, stream, streams));
  if (!node || typeof node !== "object") return node;
  if (node.type === "column_ref") {
    const owner = qualifierStream(node, streams);
    return owner !== null && owner !== stream ? { type: "null", value: null } : node;
  }
  for (const key of WHERE_CHILD_KEYS) {
    if (node[key] && typeof node[key] === "object") {
      node[key] = nullOtherStreamRefs(node[key], stream, streams);
    }
  }
  return node;
};

const checkFilterFields = (filter: string, streams: string[], fields: MultiStreamFieldContext) => {
  const parsed = fields.parse("select * from stream where " + filter);
  const refs = columnRefsOf(parsed?.where);
  const filterColumns = refs.map((ref) => ref.column);
  const errors: FilterFieldError[] = [];
  const missing = new Set<string>();
  let mapping: Map<string, Record<string, string>> | null = null;

  const qualified = qualifiedRefsOf(parsed?.where, streams);
  for (const ref of qualified) {
    const fieldName = columnName(ref.column);
    const owner = qualifierStream(ref, streams);
    if (fieldName === null || fieldName === STREAM_NAME_FIELD || owner === null) continue;
    const inOwner = fields.selectedStreamFields.some(
      (field) => field.name === fieldName && field.streams?.includes(owner),
    );
    if (!inOwner) missing.add(owner);
  }

  for (const ref of refs) {
    const fieldName = columnName(ref.column);
    if (fieldName === null || fieldName === STREAM_NAME_FIELD) continue;
    if (qualifierStream(ref, streams) !== null) continue;
    const matching = fields.selectedStreamFields.filter((field) => field.name === fieldName);
    if (matching.length > 0) {
      const count = matching[0].streams?.length ?? 0;
      if (!matching.every((field) => (field.streams?.length ?? 0) === count)) {
        errors.push({ kind: "mismatch", field: fieldName });
      }
    }

    const fieldStreams = matching.flatMap((field) => field.streams ?? []);
    let missingForField = streams.filter((stream) => !fieldStreams.includes(stream));
    if (missingForField.length === 0) continue;

    const groupId = fields.fieldToGroupId.get(fieldName.toLowerCase());
    if (groupId) {
      missingForField = missingForField.filter((stream) => {
        const equivalent = fields.selectedStreamFields.find(
          (field) =>
            field.streams?.includes(stream) &&
            fields.fieldToGroupId.get(field.name.toLowerCase()) === groupId,
        );
        if (!equivalent) return true;
        mapping = mapping ?? new Map();
        mapping.set(stream, { ...(mapping.get(stream) ?? {}), [fieldName]: equivalent.name });
        return false;
      });
    }
    if (matching.length === 0 && missingForField.length === streams.length) {
      errors.push({ kind: "missing", field: fieldName });
    }
    missingForField.forEach((stream) => missing.add(stream));
  }
  return {
    errors,
    missing,
    mapping: mapping as Map<string, Record<string, string>> | null,
    filterColumns,
    scoped: qualified.length > 0,
  };
};

const rewriteArmWhere = (
  where: string,
  stream: string,
  streams: string[],
  mapping: Record<string, string> | undefined,
  fields: MultiStreamFieldContext,
): string => {
  const parsed = fields.parse(`select * from "${stream}" WHERE ${where}`);
  if (!parsed?.where) return where;
  if (mapping) replaceColumnRefsInWhere(parsed.where, mapping);
  parsed.where = replaceStreamNameRefsInWhere(parsed.where, stream);
  parsed.where = nullOtherStreamRefs(parsed.where, stream, streams);
  const unparsed = fields.unparse(parsed).replace(/`/g, '"');
  const at = unparsed.search(/\sWHERE\s/i);
  return at < 0 ? where : unparsed.slice(at).replace(/^\sWHERE\s/i, "");
};

// Arms are joined on one line, where a -- comment would swallow every later arm and the ORDER BY.
function commentFree(where: string): string {
  return stripSqlComments(where).trim();
}

function resolveStreamFilter(raw: string, stream: string, ctx: FilterResolveContext): StreamFilter {
  const filter = raw.trim();
  const plan = planStreamsFilter(filter, [stream], ctx);
  if (plan.kind !== "freeText" && hasLimitClause(stripCommentLines(filter))) {
    throw new NonSqlLimitError();
  }
  if (isHeldPlan(plan)) throw new HeldFilterError();
  if (plan.kind !== "freeText") {
    const where = commentFree(renderPlan(plan, BLOCKED_TARGET, ctx.knownFields) ?? "");
    return { where, blocked: false, sqlNodesOnly: where, plan };
  }
  const rendered = renderPlan(plan, ctx.targets[stream] ?? BLOCKED_TARGET, ctx.knownFields);
  const where = rendered === null ? null : commentFree(rendered);
  return { where, blocked: where === null, sqlNodesOnly: "", plan };
}

export function resolveFiltersForStreams(
  raw: string,
  streams: string[],
  ctx: FilterResolveContext,
  fields?: MultiStreamFieldContext,
): ResolvedStreamFilters {
  const filter = raw.trim();
  const plan = planStreamsFilter(filter, streams, ctx);
  if (plan.kind !== "freeText" && hasLimitClause(stripCommentLines(filter))) {
    throw new NonSqlLimitError();
  }
  if (isHeldPlan(plan)) throw new HeldFilterError();
  const result: ResolvedStreamFilters = {
    perStream: new Map(),
    armRewrites: new Map(),
    excluded: [],
    errors: [],
    filterColumns: [],
    fieldMapping: null,
    plan,
  };

  if (plan.kind === "freeText") {
    for (const stream of streams) {
      const where = renderPlan(plan, ctx.targets[stream] ?? BLOCKED_TARGET, ctx.knownFields);
      if (where === null) result.excluded.push({ stream, reason: "no_fts" });
      else result.perStream.set(stream, commentFree(where));
    }
    return result;
  }

  const where = commentFree(renderPlan(plan, BLOCKED_TARGET, ctx.knownFields) ?? "");
  if (where.trim() === "" || !fields) {
    streams.forEach((stream) => result.perStream.set(stream, where));
    return result;
  }

  const check = checkFilterFields(plan.filter, streams, fields);
  result.errors = check.errors;
  result.filterColumns = check.filterColumns;
  result.fieldMapping = check.mapping;
  for (const stream of streams) {
    if (check.missing.has(stream)) {
      result.excluded.push({ stream, reason: "missing_field" });
      continue;
    }
    const mapping = check.mapping?.get(stream);
    if (!mapping && !check.scoped && !referencesStreamName(where)) {
      result.perStream.set(stream, where);
      continue;
    }
    const rewritten = rewriteArmWhere(where, stream, streams, mapping, fields);
    result.perStream.set(stream, rewritten);
    result.armRewrites.set(stream, rewritten);
  }
  return result;
}

export const useSearchQuery = (t: TranslateFn) => {
  const store = useStore();
  const router = useRouter();
  const {
    fnParsedSQL,
    hasAggregation,
    isDistinctQuery,
    isWithQuery,
    isLimitQuery,
    getOuterLimit,
    addTransformToQuery,
    fnUnparsedSQL,
    checkTimestampAlias,
  } = logsUtils();

  const { searchObj, notificationMsg, initialQueryPayload, searchAggData } = searchState();

  const filterContext = (): FilterResolveContext =>
    buildFilterContext(searchObj, store.state.zoConfig);

  const filterHeld = (): boolean => isFilterHeld(searchObj, store.state.zoConfig);

  const rejectFilter = (e: unknown, readOnly: boolean): null => {
    if (e instanceof NonSqlLimitError) {
      notificationMsg.value = NON_SQL_LIMIT_MESSAGE;
    } else if (e instanceof HeldFilterError) {
      if (!readOnly) notificationMsg.value = t("search.searchQueryEmptyOrInvalid");
    } else {
      throw e;
    }
    return null;
  };

  const multiStreamFields = (): MultiStreamFieldContext => ({
    selectedStreamFields: searchObj.data.stream.selectedStreamFields,
    fieldToGroupId: buildFieldToGroupIdMap(
      getCachedSemanticGroups(store.state.selectedOrganization?.identifier ?? "") ?? [],
    ),
    parse: (sql: string) => fnParsedSQL(sql),
    unparse: (ast: any) => fnUnparsedSQL(ast),
  });

  const getQueryReq = (isPagination: boolean): SearchRequestPayload | null => {
    searchObj.data.highlightQuery = "";
    searchObj.data.freeTextBlocked = null;

    if (!isPagination) {
      searchObj.data.queryResults = {};
    }

    closeDrawerForQuery(searchObj, isPagination);
    searchObj.meta.searchApplied = true;
    searchObj.data.functionError = "";

    searchAggData.total = 0;
    searchAggData.hasAggregation = false;

    if (
      !searchObj.data.stream.streamLists?.length ||
      searchObj.data.stream.selectedStream.length == 0
    ) {
      searchObj.loading = false;
      searchObj.data.customDownloadQueryObj = {} as SearchRequestPayload;
      return null;
    }

    if (Number.isNaN(searchObj.data.datetime.endTime))
      searchObj.data.datetime.endTime = "Invalid Date";
    if (Number.isNaN(searchObj.data.datetime.startTime))
      searchObj.data.datetime.startTime = "Invalid Date";

    const queryReq: SearchRequestPayload | null = buildSearch();
    if (queryReq) {
      recordSeverityRequest(
        captureSeverityRequest(searchObj, !!queryReq.query?.quick_mode, () => fnParsedSQL()),
      );
    }

    // Keep the query's case: str_match and re_match highlight case-sensitively.
    if (searchObj.meta.sqlMode) {
      searchObj.data.highlightQuery = searchObj.data.query.split(/where/i)?.[1] || "";
      searchObj.data.freeTextDecorations = null;
    } else {
      const ctx = filterContext();
      searchObj.data.highlightQuery = freeTextHighlight(searchObj, ctx) ?? searchObj.data.query;
      if (!isPagination) {
        searchObj.data.freeTextDecorations = freeTextDecorations(searchObj, ctx, (key, params) =>
          t(key, params ?? {}),
        );
      }
    }

    if (queryReq === null) {
      searchObj.loading = false;
      searchObj.data.errorCode = 0;
      // Download re-sends this request, which belongs to an earlier filter than the one shown.
      searchObj.data.customDownloadQueryObj = {} as SearchRequestPayload;
      if (searchObj.data.freeTextBlocked) return null;
      if (!notificationMsg.value) {
        notificationMsg.value = t("search.searchQueryEmptyOrInvalid");
      } else {
        searchObj.data.errorMsg = notificationMsg.value;
        if (filterHeld()) searchObj.data.errorCode = HELD_FILTER_ERROR_CODE;
      }
      return null;
    }

    if (!queryReq) {
      searchObj.loading = false;
      throw new Error(notificationMsg.value || t("search.somethingWentWrongCreatingSearchRequest"));
    }

    // get function definition
    addTransformToQuery(queryReq);

    if (searchObj.data.datetime.type === "relative") {
      if (!isPagination) initialQueryPayload.value = cloneDeep(queryReq);
      else {
        if (
          searchObj.meta.refreshInterval == 0 &&
          router.currentRoute.value.name == "logs" &&
          Object.prototype.hasOwnProperty.call(searchObj.data.queryResults, "hits")
        ) {
          const start_time: number = initialQueryPayload.value?.query?.start_time || 0;
          const end_time: number = initialQueryPayload.value?.query?.end_time || 0;
          queryReq.query.start_time = start_time;
          queryReq.query.end_time = end_time;
        }
      }
    }

    // copy query request for histogram query and same for customDownload
    searchObj.data.histogramQuery = JSON.parse(JSON.stringify(queryReq));

    // reset errorCode
    searchObj.data.errorCode = 0;

    //here we need to send the actual sql query for histogram
    searchObj.data.histogramQuery.query.sql = queryReq.query.sql;
    searchObj.data.histogramQuery.query.size = -1;
    delete searchObj.data.histogramQuery.query.quick_mode;
    delete searchObj.data.histogramQuery.query.from;
    delete searchObj.data.histogramQuery.aggs;
    delete queryReq.aggs;

    searchObj.data.customDownloadQueryObj = JSON.parse(JSON.stringify(queryReq));

    queryReq.query.from =
      (searchObj.data.resultGrid.currentPage - 1) * searchObj.meta.resultGrid.rowsPerPage;

    // Use configurable scan size when patterns mode is enabled to get data for pattern extraction
    queryReq.query.size =
      searchObj.meta.logsVisualizeToggle === "patterns"
        ? patternsState.value.scanSize
        : searchObj.meta.resultGrid.rowsPerPage;

    const parsedSQL: any = fnParsedSQL();

    searchObj.meta.resultGrid.showPagination = true;

    if (searchObj.meta.sqlMode == true) {
      // if query has aggregation or groupby then we need to set size to -1 to get all records
      // BUT: Don't override size when patterns mode is enabled - we need the configured scan size for pattern extraction
      if (
        (hasAggregation(parsedSQL?.columns) || parsedSQL.groupby != null) &&
        searchObj.meta.logsVisualizeToggle !== "patterns"
      ) {
        queryReq.query.size = -1;
      }

      // Don't apply LIMIT from SQL when patterns mode is enabled - we need the configured scan size for pattern extraction
      const limit: any = getOuterLimit(parsedSQL);
      if (isLimitQuery(parsedSQL) && searchObj.meta.logsVisualizeToggle !== "patterns") {
        queryReq.query.size = limit.value[0].value;
        searchObj.meta.resultGrid.showPagination = false;

        if (limit.separator == "offset") {
          queryReq.query.from = limit.value[1].value || 0;
        }
        delete queryReq.query.track_total_hits;
      }

      if (
        isDistinctQuery(parsedSQL) ||
        isWithQuery(parsedSQL) ||
        !searchObj.data.queryResults.is_histogram_eligible
      ) {
        delete queryReq.query.track_total_hits;
      }
    }

    return queryReq;
  };

  /**
   * Build search query payload with optional read-only mode
   *
   * Constructs the complete query payload for search operations. Can operate in two modes:
   * 1. Normal mode (readOnly=false): Builds query AND mutates searchObj state (clears errors, updates timestamps, etc.)
   * 2. Read-only mode (readOnly=true): Builds query WITHOUT mutating searchObj state
   *
   * Read-only mode is used for operations that need the query structure but shouldn't
   * affect the current search state (e.g., EXPLAIN/ANALYZE queries in QueryPlanDialog).
   *
   * Mutations that are skipped in read-only mode:
   * - searchObj.data.filterErrMsg, missingStreamMessage, missingStreamMultiStreamFilter
   * - searchObj.data.stream.interestingFieldList (creates filtered copy instead)
   * - searchObj.data.datetime timestamps
   * - searchObj.meta.resultGrid.chartKeyFormat and chartInterval
   * - searchObj.data.queryResults.hits (not cleared when LIMIT is present)
   *
   * @param readOnly - If true, prevents all mutations to searchObj (default: false)
   * @returns SearchRequestPayload - The constructed query payload, or null on error
   */
  const buildSearch = (
    readOnly: boolean = false,
    ignoreQuickMode: boolean = false,
    filterOverride?: string,
  ): SearchRequestPayload | null => {
    try {
      let query = (filterOverride ?? searchObj.data.query).trim();

      // Only clear error messages in normal mode
      if (!readOnly) {
        searchObj.data.filterErrMsg = "";
        searchObj.data.missingStreamMessage = raw("");
        searchObj.data.stream.missingStreamMultiStreamFilter = [];
        searchObj.data.freeTextExcluded = [];
        searchObj.data.freeTextBlocked = null;
        searchObj.data.sqlSyntaxErrorRanges = [];
      }

      // Pre-flight SQL syntax check — runs only in SQL mode, before firing the query.
      // Skipped past SQL_PARSE_MAX_DEPTH: astify() is exponential in paren nesting
      // depth and would freeze the tab for seconds; the server still validates.
      if (
        !readOnly &&
        searchObj.meta.sqlMode &&
        query &&
        !isExplainQuery(query) &&
        maxParenDepth(query) <= SQL_PARSE_MAX_DEPTH
      ) {
        try {
          const _sqlParser = new SqlParser();
          _sqlParser.astify(query);
        } catch (syntaxErr: any) {
          // Suppress parser-limitation false positives — these are valid SQL
          // constructs the PEG parser can't handle (e.g. SUM(COUNT(*)) OVER,
          // COALESCE in PARTITION BY) but the DataFusion backend accepts.
          if (isParserLimitation(syntaxErr)) {
            // continue past the error — don't block the query
          } else {
            const loc = syntaxErr?.location?.start;
            const line = loc?.line ?? 1;
            const col = loc?.column ?? 1;
            const msg = buildContextualSqlMessage(query, syntaxErr);
            searchObj.data.errorMsg = t("search.sqlSyntaxErrorDetail", {
              line,
              column: col,
              message: msg,
            });
            searchObj.data.sqlSyntaxErrorRanges = [
              // msg is string|null; `!` is compile-time only (null passes through unchanged).
              { startLine: line, endLine: line, column: col, error: msg! },
            ];
          }
        }
      }

      const req: any = {
        query: {
          sql: searchObj.meta.sqlMode
            ? query
            : 'select [FIELD_LIST][QUERY_FUNCTIONS] from "[INDEX_NAME]" [WHERE_CLAUSE]',
          start_time: (new Date().getTime() - 900000) * 1000,
          end_time: new Date().getTime() * 1000,
          from:
            searchObj.meta.resultGrid.rowsPerPage * (searchObj.data.resultGrid.currentPage - 1) ||
            0,
          size: searchObj.meta.resultGrid.rowsPerPage,
          quick_mode: searchObj.meta.quickMode && !ignoreQuickMode,
        },
      };

      if (
        config.isEnterprise == "true" &&
        store.state.zoConfig.super_cluster_enabled &&
        featureState(store.state.zoConfig.features, "super_cluster") !== "locked"
      ) {
        req["regions"] = searchObj.meta.regions;
        req["clusters"] = searchObj.meta.clusters;
      }

      // Read-only must not mutate the list; see interestingFields.ts for the predicate.
      const interestingFields: string[] = readOnly
        ? selectableInterestingFields(
            searchObj.data.stream.interestingFieldList,
            searchObj.data.stream.selectedStreamFields,
          )
        : pruneInterestingFields(
            searchObj.data.stream.interestingFieldList,
            searchObj.data.stream.selectedStreamFields,
          );

      // Replace field list placeholder with appropriate values
      if (interestingFields.length > 0 && searchObj.meta.quickMode && !ignoreQuickMode) {
        if (searchObj.data.stream.selectedStream.length == 1) {
          req.query.sql = req.query.sql.replace(
            "[FIELD_LIST]",
            interestingFields.map((field: string) => quoteSqlIdentifierIfNeeded(field)).join(","),
          );
        }
      } else if (searchObj.data.stream.selectedStream.length <= 1) {
        req.query.sql = req.query.sql.replace("[FIELD_LIST]", "*");
      }

      const timestamps: any =
        searchObj.data.datetime.type === "relative"
          ? getConsumableRelativeTime(searchObj.data.datetime.relativeTimePeriod)
          : cloneDeep(searchObj.data.datetime);

      // Only mutate datetime timestamps in normal mode.
      // Guard shouldIgnoreWatcher so the datetime watcher in Index.vue does not
      // re-fire runQueryFn when we update these values internally — otherwise
      // every buildSearch() call on a relative time range would trigger the
      // watcher and create an infinite query loop.
      if (searchObj.data.datetime.type === "relative" && !readOnly) {
        searchObj.shouldIgnoreWatcher = true;
        searchObj.data.datetime.startTime = timestamps.startTime;
        searchObj.data.datetime.endTime = timestamps.endTime;
        // Reset on next tick so the watcher has a chance to observe the flag
        // before processing any pending reactive updates.
        Promise.resolve().then(() => {
          searchObj.shouldIgnoreWatcher = false;
        });
      }

      if (timestamps.startTime != "Invalid Date" && timestamps.endTime != "Invalid Date") {
        if (timestamps.startTime > timestamps.endTime) {
          notificationMsg.value = t("search.startTimeGreaterThanEndTime");
          return null;
        }

        // Only set chartKeyFormat in normal mode
        if (!readOnly) {
          searchObj.meta.resultGrid.chartKeyFormat = "HH:mm:ss";
        }

        req.query.start_time = timestamps.startTime;
        req.query.end_time = timestamps.endTime;

        // Only set chart interval in normal mode
        if (!readOnly) {
          setChartInterval(req);
        }
      } else {
        if (timestamps.startTime == "Invalid Date") {
          notificationMsg.value = t("search.selectedStartTimeInvalid");
        } else if (timestamps.endTime == "Invalid Date") {
          notificationMsg.value = t("search.selectedEndTimeInvalid");
        } else {
          notificationMsg.value = t("search.invalidDateFormat");
        }
        return null;
      }

      if (searchObj.meta.sqlMode == true) {
        return handleSqlMode(query, req, readOnly);
      } else {
        return handleNonSqlMode(query, req, ignoreQuickMode, readOnly);
      }
    } catch (e: any) {
      notificationMsg.value = t("search.errorConstructingSearchQuery");
      return null;
    }
  };

  const setChartInterval = (req: any) => {
    const timeDiff = req.query.end_time - req.query.start_time;

    searchObj.meta.resultGrid.chartInterval = "10 second";
    searchObj.meta.resultGrid.chartKeyFormat = "HH:mm:ss";

    if (timeDiff >= 1000000 * 60 * 30) {
      searchObj.meta.resultGrid.chartInterval = "15 second";
    }
    if (timeDiff >= 1000000 * 60 * 60) {
      searchObj.meta.resultGrid.chartInterval = "30 second";
    }
    if (timeDiff >= 1000000 * 3600 * 2) {
      searchObj.meta.resultGrid.chartInterval = "1 minute";
      searchObj.meta.resultGrid.chartKeyFormat = "MM-DD HH:mm";
    }
    if (timeDiff >= 1000000 * 3600 * 6) {
      searchObj.meta.resultGrid.chartInterval = "5 minute";
    }
    if (timeDiff >= 1000000 * 3600 * 24) {
      searchObj.meta.resultGrid.chartInterval = "30 minute";
    }
    if (timeDiff >= 1000000 * 86400 * 7) {
      searchObj.meta.resultGrid.chartInterval = "1 hour";
    }
    if (timeDiff >= 1000000 * 86400 * 30) {
      searchObj.meta.resultGrid.chartInterval = "1 day";
      searchObj.meta.resultGrid.chartKeyFormat = "YYYY-MM-DD";
    }
  };

  const handleSqlMode = (
    query: string,
    req: any,
    readOnly: boolean = false,
  ): SearchRequestPayload | null => {
    // Only mutate query in normal mode
    if (!readOnly) {
      searchObj.data.query = query;
    }
    const parsedSQL: any = fnParsedSQL();

    if (parsedSQL != undefined) {
      if (!checkTimestampAlias(searchObj.data.query)) {
        const errorMsg = t("search.aliasNotAllowed", {
          alias: store.state.zoConfig.timestamp_column || "_timestamp",
        });
        notificationMsg.value = errorMsg;
        return null;
      }

      if (Array.isArray(parsedSQL) && parsedSQL.length == 0) {
        notificationMsg.value = t("search.sqlQueryMissingOrInvalid");
        return null;
      }

      if (!parsedSQL?.columns?.length && !searchObj.meta.sqlMode) {
        notificationMsg.value = t("search.noColumnFoundInStream");
        return null;
      }

      const limit: any = getOuterLimit(parsedSQL);
      if (isLimitQuery(parsedSQL)) {
        req.query.size = limit.value[0].value;

        if (limit.separator == "offset") {
          req.query.from = limit.value[1].value || 0;
        }

        query = fnUnparsedSQL(parsedSQL);
        query = query.replace(/`/g, '"');

        // CRITICAL: Only clear queryResults.hits in normal mode
        // This prevents resetting the logs page results when opening QueryPlanDialog
        if (!readOnly) {
          searchObj.data.queryResults.hits = [];
        }
      }
    }

    req.query.sql = stripCommentLines(query);
    req.query["sql_mode"] = "full";

    return finalizeRequest(req);
  };

  /**
   * Convenience wrapper for read-only mode
   * Use this when you need the query payload without mutating searchObj
   */
  const getSearchQueryPayload = (): SearchRequestPayload | null => {
    return buildSearch(true);
  };

  const handleNonSqlMode = (
    query: string,
    req: any,
    ignoreQuickMode: boolean = false,
    readOnly: boolean = false,
  ): SearchRequestPayload | null => {
    req.query.sql = req.query.sql.replace("[QUERY_FUNCTIONS]", "");

    if (searchObj.data.stream.selectedStream.length > 1) {
      return handleMultiStream(query, req, ignoreQuickMode, readOnly);
    }

    const stream = searchObj.data.stream.selectedStream[0];
    let resolved: StreamFilter;
    try {
      resolved = resolveStreamFilter(query, stream, filterContext());
    } catch (e) {
      return rejectFilter(e, readOnly);
    }

    if (resolved.where === null) {
      if (!readOnly) markFreeTextBlocked(searchObj, [stream], resolved.plan);
      return null;
    }

    const whereClause = resolved.where;
    if (whereClause.trim() != "") {
      req.query.sql = req.query.sql.split("[WHERE_CLAUSE]").join(" WHERE " + whereClause);
    } else {
      req.query.sql = req.query.sql.replace("[WHERE_CLAUSE]", "");
    }
    req.query.sql = req.query.sql.replace("[INDEX_NAME]", stream);

    return finalizeRequest(req);
  };

  const armProjection = (stream: string, ignoreQuickMode: boolean): string => {
    if (!searchObj.meta.quickMode || ignoreQuickMode) {
      return "*";
    }

    const timestampCol = store.state.zoConfig.timestamp_column || "_timestamp";
    const fields = searchObj.data.stream.interestingFieldList.filter((field: string) =>
      searchObj.data.stream.selectedStreamFields.some(
        (streamField: any) => streamField?.name === field && streamField?.streams?.includes(stream),
      ),
    );

    if (fields.length === 0) {
      return "*";
    }

    // A set operation is never rewritten by AddTimestampVisitor, so the arm must ask for _timestamp.
    return [timestampCol, ...fields.filter((field: string) => field !== timestampCol)]
      .map((field: string) => quoteSqlIdentifierIfNeeded(field))
      .join(",");
  };

  const writeMultiStreamState = (resolved: ResolvedStreamFilters) => {
    searchObj.data.stream.filteredField = resolved.filterColumns;
    searchObj.data.filterErrMsg = resolved.errors
      .map((error) =>
        error.kind === "mismatch"
          ? t("search.fieldStreamCountMismatch", { field: error.field })
          : t("search.fieldMissingInStreams", { field: error.field }),
      )
      .join("");

    const missing = resolved.excluded.filter((e) => e.reason === "missing_field");
    const noFts = resolved.excluded.filter((e) => e.reason === "no_fts");
    searchObj.data.stream.missingStreamMultiStreamFilter = resolved.excluded.map((e) => e.stream);
    searchObj.data.freeTextExcluded = noFts.map((e) => e.stream);
    const missingStreams = missing.map((entry) => entry.stream).join(", ");
    const noFtsStreams = noFts.map((entry) => entry.stream).join(", ");
    searchObj.data.missingStreamMessage =
      missing.length && noFts.length
        ? t("search.missingStreamAndNoFts", { missingStreams, noFtsStreams })
        : missing.length
          ? t("search.missingStreamFilterFields", { streams: missingStreams })
          : noFts.length
            ? t("search.freeTextNotSearched", { streams: noFtsStreams })
            : raw("");
  };

  const handleMultiStream = (
    query: string,
    req: any,
    ignoreQuickMode: boolean = false,
    readOnly: boolean = false,
  ): SearchRequestPayload | null => {
    const selected: string[] = [
      ...new Set<string>(searchObj.data.stream.selectedStream.join(",").split(",")),
    ].filter((stream: string) => stream.trim() !== "");

    let resolved: ResolvedStreamFilters;
    try {
      resolved = resolveFiltersForStreams(query, selected, filterContext(), multiStreamFields());
    } catch (e) {
      return rejectFilter(e, readOnly);
    }
    if (!readOnly) writeMultiStreamState(resolved);
    if (resolved.errors.length > 0) return null;

    const streams = selected.filter((stream) => resolved.perStream.has(stream));
    if (streams.length === 0) {
      const noFts = resolved.excluded.filter((e) => e.reason === "no_fts").map((e) => e.stream);
      if (!readOnly && noFts.length > 0) markFreeTextBlocked(searchObj, noFts, resolved.plan);
      return null;
    }

    const preSQLQuery = req.query.sql;
    const arms: string[] = streams.map((item: string) => {
      const where = resolved.perStream.get(item) ?? "";
      const finalQuery =
        where.trim() !== ""
          ? preSQLQuery.split("[WHERE_CLAUSE]").join(" WHERE " + where)
          : preSQLQuery.replace("[WHERE_CLAUSE]", "");
      return finalQuery
        .replace("[INDEX_NAME]", item)
        .replace(
          "[FIELD_LIST]",
          `${armProjection(item, ignoreQuickMode)}, '${item}' as _stream_name`,
        );
    });

    // BY NAME merges differing columns, ALL keeps duplicate events, and a set operation gets no implicit ORDER BY.
    req.query.sql =
      arms.length > 1
        ? `${arms.join(" UNION ALL BY NAME ")} ORDER BY ${
            store.state.zoConfig.timestamp_column || "_timestamp"
          } DESC`
        : arms[0];

    return req;
  };

  const finalizeRequest = (req: any): SearchRequestPayload => {
    if (searchObj.data.resultGrid.currentPage > 1 || searchObj.meta.showHistogram === false) {
      if (searchObj.meta.showHistogram === false) {
        searchObj.data.histogram = {
          xData: [],
          yData: [],
          breakdownField: null,
          breakdownSeries: null,
          chartParams: {
            title: raw(""),
            titleParts: null,
            unparsed_x_data: [],
            timezone: "",
          },
          errorCode: 0,
          errorMsg: "",
          errorDetail: "",
        };
        searchObj.meta.histogramDirtyFlag = true;
      } else {
        searchObj.meta.histogramDirtyFlag = false;
      }
    }

    if (store.state.zoConfig.sql_base64_enabled) {
      req["encoding"] = "base64";
      req.query.sql = b64EncodeUnicode(req.query.sql);
    }

    return req;
  };

  /** Resolves the filter for the selected streams as a normal-mode run does, and records its notices. */
  const resolveFilterForStreams = (
    filter: string = searchObj.data.query,
  ): ResolvedStreamFilters | null => {
    searchObj.data.filterErrMsg = "";
    searchObj.data.missingStreamMessage = raw("");
    searchObj.data.stream.missingStreamMultiStreamFilter = [];
    const streams: string[] = searchObj.data.stream.selectedStream;
    try {
      const resolved = resolveFiltersForStreams(
        filter,
        streams,
        filterContext(),
        multiStreamFields(),
      );
      writeMultiStreamState(resolved);
      return resolved;
    } catch (e) {
      if (!(e instanceof NonSqlLimitError) && !(e instanceof HeldFilterError)) throw e;
      return null;
    }
  };

  const validateFilterForMultiStream = (filter: string = searchObj.data.query): boolean => {
    resolveFilterForStreams(filter);
    return searchObj.data.filterErrMsg === "";
  };

  const extractFilterColumns = (expression: any): any[] => extractFilterColumnsOf(expression);

  return {
    getQueryReq,
    buildSearch,
    getSearchQueryPayload,
    resolveFilterForStreams,
    validateFilterForMultiStream,
    extractFilterColumns,
  };
};

export default useSearchQuery;
