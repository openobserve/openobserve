// Copyright 2026 OpenObserve Inc.

import { cloneDeep } from "lodash-es";
import type { TranslateFn } from "@/types/i18n";
import type { SearchObject } from "@/composables/useLogs/searchState";
import {
  relaxFieldInWhereAST,
  type ExtendedParsedSQLResult,
} from "@/composables/useLogs/logsUtils";
import {
  freeTextWhereByStream,
  isFilterHeld,
  type FreeTextZoConfig,
} from "@/composables/useLogs/freeTextSearch";
import { enrichmentValuesRange, type FieldValuesRequest } from "@/composables/useFieldValuesStream";
import { addSpacesToOperators, b64EncodeUnicode } from "@/utils/zincutils";
import { getConsumableRelativeTime } from "@/utils/date";
import { quoteFieldNames } from "@/utils/query/quoteFieldNames";
import { armSelectList } from "@/utils/query/quickModeFieldList";
import { containsSubquery } from "@/utils/traces/tracesSql";
import { canonicalSql } from "../canonicalSql";

const INDEX_PLACEHOLDER = "[INDEX_NAME]";

export interface TimeRange {
  startTime: number;
  endTime: number;
}

export interface ValuesPlan {
  error?: string;
  payloads: FieldValuesRequest[];
  /** What the requests ask, compared with another run's; one text more for a filter SQL mode would write differently. */
  comparable: string[];
  /** The values API drops the WHERE of a request sent, so the counts cover the whole stream. */
  wholeStream?: boolean;
}

/** What a run asks of every field's values, read once so open fields can be compared with it when it lands. */
export interface ValuesQuery {
  context: string;
  perStreamQueries: Record<string, string>;
  /** The SELECT list SQL mode would write for the filter, where it is not `*`. */
  sqlModeColumns?: string;
  held: boolean;
  /** Leaves out a stream that lacks a filtered field. */
  textWhere: Map<string, string> | null;
  /** The per-stream queries come from a join, so each one leaves the WHERE out as the values API would. */
  perStreamDropsWhere: boolean;
  regions: FieldValuesRequest["regions"];
  clusters: FieldValuesRequest["clusters"];
}

export interface ValuesPlanDeps {
  searchObj: SearchObject;
  zoConfig: () => FreeTextZoConfig & { query_values_default_num?: number };
  t: TranslateFn;
  fnParsedSQL: (sql: string) => ExtendedParsedSQLResult;
  fnUnparsedSQL: (ast: unknown) => string;
  extractValueQuery: () => Record<string, string>;
  /** One stream's WHERE as the grid runs it; null when the grid leaves the stream out. */
  resolveWhereForStream: (filter: string, stream: string) => string | null;
}

/** A schema-field name typed bare in quick mode is quoted so reserved words parse as columns. */
export const quoteSchemaFieldsInWhere = (whereClause: string, fieldNames: string[]): string =>
  quoteFieldNames(addSpacesToOperators(whereClause), fieldNames);

/** The range a values request covers: the page's range, or the documents of an enrichment table. */
export const valuesTimeRange = (searchObj: SearchObject): TimeRange => {
  const datetime = searchObj.data.datetime;
  let range =
    datetime.type === "relative"
      ? getConsumableRelativeTime(datetime.relativeTimePeriod)
      : cloneDeep(datetime);
  if (searchObj.data.stream.streamType === "enrichment_tables") {
    const stream = searchObj.data.streamResults?.list?.find((entry: { name: string }) =>
      searchObj.data.stream.selectedStream.includes(entry.name),
    );
    if (stream?.stats) range = enrichmentValuesRange(stream.stats);
  }
  return { startTime: range?.startTime || 0, endTime: range?.endTime || 0 };
};

/** True when the values API drops this SQL's WHERE: a WITH, a set operation, a join, a FROM that is no plain stream, or a subquery anywhere. */
export const countsCoverWholeStream = (
  parsed: ExtendedParsedSQLResult | null | undefined,
): boolean => {
  if (!parsed) return false;
  if (parsed.with?.length || parsed._next) return true;
  const from: unknown[] = Array.isArray(parsed.from) ? parsed.from : [];
  if (from.length > 1 || from.some((entry) => !!(entry as { expr?: unknown })?.expr)) return true;
  const { columns, where, groupby, having, orderby } = parsed as ExtendedParsedSQLResult & {
    having?: unknown;
  };
  return containsSubquery([columns, where, groupby, having, orderby]);
};

// Per-stream SQL-mode queries name the placeholder bare, so it is unquoted first and every stream goes in double-quoted.
const withStreamName = (sql: string, stream: string): string =>
  sql
    .replace(`"${INDEX_PLACEHOLDER}"`, INDEX_PLACEHOLDER)
    .replace(INDEX_PLACEHOLDER, () => `"${stream.replace(/"/g, '""')}"`);

export function createValuesPlanner(deps: ValuesPlanDeps) {
  const { searchObj, t } = deps;

  // Parses and re-renders the per-stream SQL without the field's own condition; unparseable SQL is sent as is.
  const withoutOwnCondition = (
    sql: string,
    fieldName: string,
  ): { sql: string; wholeStream: boolean; comparable: string } => {
    const asIs = { sql, wholeStream: false, comparable: sql.trim() };
    try {
      const parsed = deps.fnParsedSQL(sql);
      if (!(parsed?.from?.length > 0)) return asIs;
      const relaxed = { ...parsed, where: relaxFieldInWhereAST(parsed.where, fieldName) };
      const rendered = deps.fnUnparsedSQL(relaxed).replace(/`/g, '"');
      return {
        sql: rendered || sql,
        wholeStream: countsCoverWholeStream(relaxed),
        comparable: canonicalSql(relaxed),
      };
    } catch {
      return asIs;
    }
  };

  // SQL mode re-renders the query (a UNION the parser rejects falls back to a plain select); quick mode is a WHERE.
  const baseQueryContext = (): string => {
    const query = searchObj.data.query;
    if (searchObj.meta.sqlMode === true && query.trim().length) {
      const parsed = deps.fnParsedSQL(query);
      let context = deps.fnUnparsedSQL(parsed).replace(/`/g, '"') || "";
      if (context === "" && parsed.columns?.length === 0 && parsed.from?.length === 0) {
        context = `SELECT * FROM "${INDEX_PLACEHOLDER}"`;
      }
      return context;
    }
    const fieldNames = searchObj.data.stream.selectedStreamFields.map(
      (field: { name: string }) => field.name,
    );
    const whereClause = query.trim() ? quoteSchemaFieldsInWhere(query.trim(), fieldNames) : "";
    return `SELECT * FROM "${INDEX_PLACEHOLDER}"${whereClause ? ` WHERE ${whereClause}` : ""}`;
  };

  // Turning SQL mode on writes the quick mode columns out; only one stream's query is counted with them.
  const sqlModeColumns = (): string | undefined => {
    const { selectedStream, selectedStreamFields, interestingFieldList } = searchObj.data.stream;
    if (searchObj.meta.sqlMode || !searchObj.meta.quickMode || selectedStream.length !== 1) return;
    const names = selectedStreamFields.map((field: { name: string }) => field.name);
    const columns = armSelectList(interestingFieldList, new Set(names));
    return columns === "*" ? undefined : columns;
  };

  // A stream the text filter cannot search is named.
  const nothingToAskError = (streams: string[], textWhere: Map<string, string> | null) => {
    const skipped = streams.filter((stream) => textWhere?.get(stream) === "FALSE");
    return skipped.length
      ? skipped.map((stream) => t("search.noFtsRecovery.skipped", { stream })).join(" ")
      : t("logs.indexList.filterNotValidForStreams");
  };

  const streamContextFor = (
    stream: string,
    context: string,
    several: boolean,
    textWhere: Map<string, string> | null,
    perStreamQueries: Record<string, string>,
  ): string | null => {
    let streamContext = several ? `SELECT * FROM "${INDEX_PLACEHOLDER}"` : context;
    if (textWhere) {
      const where = textWhere.get(stream) ?? "FALSE";
      if (where === "FALSE") return null;
      streamContext = `SELECT * FROM "${INDEX_PLACEHOLDER}"${where ? ` WHERE ${where}` : ""}`;
    }
    // Per-stream queries exist only for SQL mode over several streams.
    if (perStreamQueries[stream]) streamContext = perStreamQueries[stream];
    return streamContext === "" ? null : streamContext;
  };

  // Over several streams the grid leaves out one that lacks a filtered field, and may rename the field in another.
  const textWhereByStream = (): Map<string, string> | null => {
    const rendered = freeTextWhereByStream(searchObj, deps.zoConfig());
    if (!rendered || rendered.size < 2) return rendered;
    const resolved = new Map<string, string>();
    for (const [stream, text] of rendered) {
      const where =
        text === "FALSE" ? text : deps.resolveWhereForStream(searchObj.data.query, stream);
      if (where !== null) resolved.set(stream, where);
    }
    return resolved;
  };

  // Reads the page's query, text filter, regions and clusters as they stand now.
  const captureValuesQuery = (): ValuesQuery => {
    const zoConfig = deps.zoConfig();
    const context = baseQueryContext();
    const perStream =
      searchObj.meta.sqlMode === true && searchObj.data.stream.selectedStream.length > 1;
    const perStreamQueries = perStream ? deps.extractValueQuery() : {};
    const held = isFilterHeld(searchObj, zoConfig);
    return {
      perStreamDropsWhere:
        perStream && (deps.fnParsedSQL(searchObj.data.query)?.from?.length ?? 0) > 1,
      context,
      perStreamQueries,
      sqlModeColumns: sqlModeColumns(),
      held,
      textWhere: held ? null : textWhereByStream(),
      // Copied, so a selection edited in place does not change the run's.
      regions: searchObj.meta.regions && [...searchObj.meta.regions],
      clusters: searchObj.meta.clusters && [...searchObj.meta.clusters],
    };
  };

  // Every stream holding the field is asked and the page's search error state is never touched; several streams count unfiltered.
  const buildValuesPlan = (
    name: string,
    streams: string[],
    range: TimeRange,
    query: ValuesQuery,
  ): ValuesPlan => {
    const zoConfig = deps.zoConfig();
    const { context, perStreamQueries, held, textWhere, perStreamDropsWhere } = query;
    const { regions, clusters } = query;

    if (held) {
      return { error: t("search.searchQueryEmptyOrInvalid"), payloads: [], comparable: [context] };
    }
    if (
      !streams.length ||
      (textWhere && streams.every((s) => (textWhere.get(s) ?? "FALSE") === "FALSE"))
    ) {
      return {
        error: nothingToAskError(streams, textWhere),
        payloads: [],
        comparable: [context],
      };
    }

    const payloads: FieldValuesRequest[] = [];
    const comparable: string[] = [];
    let sqlModeComparable: string | undefined;
    let wholeStream = false;
    for (const stream of streams) {
      const streamContext = streamContextFor(
        stream,
        context,
        streams.length > 1,
        textWhere,
        perStreamQueries,
      );
      if (streamContext === null) continue;
      const statement = withStreamName(streamContext, stream);
      const sent = withoutOwnCondition(statement, name);
      comparable.push(sent.comparable);
      if (query.sqlModeColumns) {
        const written = statement.replace(/^SELECT \*/, () => `SELECT ${query.sqlModeColumns}`);
        sqlModeComparable = JSON.stringify([withoutOwnCondition(written, name).comparable]);
      }
      wholeStream ||= sent.wholeStream || (perStreamDropsWhere && !!perStreamQueries[stream]);
      payloads.push({
        fields: [name],
        size: zoConfig.query_values_default_num || 10,
        no_count: false,
        regions,
        clusters,
        start_time: range.startTime,
        end_time: range.endTime,
        timeout: 30000,
        stream_name: stream,
        stream_type: searchObj.data.stream.streamType,
        use_cache: (globalThis as { use_cache?: boolean }).use_cache ?? true,
        sql: b64EncodeUnicode(sent.sql) || "",
      });
    }
    return {
      payloads,
      wholeStream,
      comparable: [JSON.stringify(comparable), ...(sqlModeComparable ? [sqlModeComparable] : [])],
    };
  };

  return { buildValuesPlan, captureValuesQuery };
}
