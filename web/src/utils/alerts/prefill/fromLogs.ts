// Copyright 2026 OpenObserve Inc.

// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.

// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/**
 * Logs search → AlertPrefill.
 *
 * Takes a plain snapshot of `searchObj`, never the reactive object itself, so
 * the adapter stays pure (invariant 5). The caller is responsible for supplying
 * `resolvedSql` from `getSearchQueryPayload()` — that is the query the backend
 * would actually run, complete with the non-SQL-mode WHERE templating and
 * multi-stream handling that reimplementing here would only get wrong.
 */

import {
  ALERT_PREFILL_VERSION,
  type AlertPrefill,
  type AlertPrefillConditionGroup,
  type AlertPrefillStreamQuery,
  type AlertPrefillWarning,
} from "@/ts/interfaces/alertPrefill";
import { parseSqlFilter } from "@/utils/query/filterBarParser";
import type { FilterNode } from "@/utils/query/filterBar";
import { ENGINE_SPELLINGS, engineCodec } from "@/components/filterBar/codecs/engineCodec";
import {
  firstAggregateAlias,
  hasHistogramBucketing,
  periodMinutesFromRange,
  sanitizeAlertNamePart,
  stripDisplayOnlyClauses,
  warn,
  type PrefillTimeRange,
} from "../alertPrefill";

export interface LogsPrefillInput {
  streamNames: string[];
  streamType: string;
  /** True when the editor holds full SQL; false when it holds a filter fragment. */
  sqlMode: boolean;
  /** searchObj.data.query — raw editor content. */
  rawQuery: string;
  /** getSearchQueryPayload()?.query.sql — the resolved, backend-ready SQL. */
  resolvedSql: string;
  /** searchObj.data.tempFunctionContent, when a VRL function is applied. */
  vrl?: string | null;
  /** Which transform the user attached; "action" cannot be represented. */
  transformType?: "function" | "action" | null;
  datetime?: PrefillTimeRange | null;
  timezone?: string;
  /** Whether the last run returned any rows — drives an informational note. */
  hasResults?: boolean;
  /** The filter was held, so `resolvedSql` reads the stream without it. */
  heldFilterDropped?: boolean;
}

/**
 * Flatten the live `searchObj` into the plain snapshot the adapter takes.
 *
 * Separated from the adapter so the "which field goes where" mapping is itself
 * pure and testable — the logs page then only has to decide which query payload
 * to hand over, which is the one thing it genuinely knows.
 */
export const logsAlertSnapshot = (
  searchObj: any,
  resolvedSql: string,
  timezone?: string,
  heldFilterDropped?: boolean,
): LogsPrefillInput => ({
  streamNames: searchObj?.data?.stream?.selectedStream ?? [],
  streamType: searchObj?.data?.stream?.streamType ?? "logs",
  sqlMode: !!searchObj?.meta?.sqlMode,
  rawQuery: searchObj?.data?.query ?? "",
  resolvedSql,
  vrl: searchObj?.data?.tempFunctionContent ?? null,
  transformType: searchObj?.data?.transformType ?? null,
  datetime: searchObj?.data?.datetime
    ? {
        type: searchObj.data.datetime.type,
        relativeTimePeriod: searchObj.data.datetime.relativeTimePeriod,
        startTime: searchObj.data.datetime.startTime,
        endTime: searchObj.data.datetime.endTime,
      }
    : null,
  timezone,
  hasResults: (searchObj?.data?.queryResults?.hits?.length ?? 0) > 0,
  ...(heldFilterDropped ? { heldFilterDropped } : {}),
});

/** The alert form refuses a top-level `SELECT *`; the user has to pick columns or a count. */
const SELECT_STAR = /^\s*select\s+(?:distinct\s+)?\*/i;

/** Count the streams a SQL statement reads, to spot joins we can't represent. */
const readsMultipleStreams = (sql: string): boolean => {
  const matches = sql.match(/\b(?:from|join)\s+["'`]?[\w.-]+["'`]?/gi);
  if (!matches) return false;
  const streams = new Set(
    matches.map((m) =>
      m
        .replace(/^\s*\w+\s+/i, "")
        .replace(/["'`]/g, "")
        .toLowerCase(),
    ),
  );
  return streams.size > 1;
};

const engineCanDraw = (node: FilterNode): boolean => {
  if (node.kind === "raw") return false;
  if (node.kind === "group") return !node.negate && node.items.every(engineCanDraw);
  return !!node.field && node.operator in ENGINE_SPELLINGS && !node.isSpelling;
};

const FILTER_TOKEN =
  /\s+|'(?:[^']|'')*'|"(?:[^"]|"")*"|-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?|<=|>=|!=|<>|[=<>()]|[A-Za-z_][\w.]*/y;
const COMPARISONS = new Set(["=", "!=", "<", "<=", ">", ">="]);
const KEYWORDS = /^(?:and|or|not|is|null|true|false|like|ilike|in|between)$/i;

/**
 * The count SQL is always exact, so the builder takes only what it evaluates the same way:
 * AND/OR of `field <op> 'text'|integer` and `field IS [NOT] NULL` on a real column.
 */
const isPlainFilter = (where: string): boolean => {
  const tokens: string[] = [];
  for (FILTER_TOKEN.lastIndex = 0; FILTER_TOKEN.lastIndex < where.length;) {
    const match = FILTER_TOKEN.exec(where);
    if (!match) return false;
    if (match[0].trim()) tokens.push(match[0]);
  }
  let at = 0;
  const keyword = (word: string) => tokens[at]?.toLowerCase() === word && !!++at;
  const field = (): boolean => {
    const token = tokens[at++] ?? "";
    const name = token.startsWith('"') ? token.slice(1, -1) : token;
    // Logs puts a literal in place of _stream_name, so it names no column.
    if (!/^[A-Za-z_"]/.test(token) || name.toLowerCase() === "_stream_name") return false;
    return token.startsWith('"') || !KEYWORDS.test(token);
  };
  const leaf = (): boolean => {
    if (!field()) return false;
    if (keyword("is")) return (keyword("not"), keyword("null"));
    if (!COMPARISONS.has(tokens[at++])) return false;
    const value = tokens[at++] ?? "";
    // The builder keeps a value as text: an empty one is refused, a fraction misread as i64.
    return /^'(?:[^']|'')+'$/.test(value) || /^-?\d+$/.test(value);
  };
  const term = (): boolean => {
    if (tokens[at] !== "(") return leaf();
    at++;
    return expression() && tokens[at++] === ")";
  };
  const expression = (): boolean => {
    if (!term()) return false;
    while (keyword("and") || keyword("or")) if (!term()) return false;
    return true;
  };
  return tokens.length > 0 && expression() && at === tokens.length;
};

// Ids by position, so the adapter stays pure (the codec mints random ones).
const relabel = (node: any, path: string): void => {
  if (node.filterType === "group") {
    node.groupId = `logs-filter${path}`;
    node.conditions.forEach((child: any, i: number) => relabel(child, `${path}-${i}`));
  } else {
    node.id = `logs-filter${path}`;
  }
};

/** The filter as alert builder conditions, or null when the builder cannot draw all of it. */
const filterConditions = (filter: string): AlertPrefillConditionGroup | null => {
  const tree = isPlainFilter(filter) ? parseSqlFilter(filter) : null;
  if (!tree || !tree.items.length || !engineCanDraw(tree)) return null;
  const group = engineCodec().serialize(tree, { fields: [] }) as AlertPrefillConditionGroup;
  relabel(group, "");
  return group;
};

const quoteStream = (name: string): string => `"${name.replace(/"/g, '""')}"`;

// `select <projection> from "s" WHERE w` → [s, w]; a multi-stream arm projects `*, 's' as _stream_name`.
const RESOLVED_ARM =
  /^\s*select\s+[\s\S]*?\s+from\s+("(?:[^"]|"")*"|[\w.-]+)\s*(?:where\s+([\s\S]*))?$/i;

const unquoteStream = (name: string): string =>
  name.startsWith('"') ? name.slice(1, -1).replace(/""/g, '"') : name;

/** The arms of a multi-stream `… UNION ALL [BY NAME] …`; a UNION inside quotes or brackets is text. */
const unionArms = (sql: string): string[] => {
  const arms: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < sql.length; i++) {
    const char = sql[i];
    if (char === "'" || char === '"') {
      const close = sql.indexOf(char, i + 1);
      if (close < 0) break;
      i = close;
    } else if (char === "(") depth++;
    else if (char === ")") depth--;
    else if (depth === 0 && /\s/.test(char)) {
      const union = sql.slice(i).match(/^\s+union\s+all(?:\s+by\s+name)?\s+/i);
      if (union) {
        arms.push(sql.slice(start, i));
        start = i + union[0].length;
        i = start - 1;
      }
    }
  }
  arms.push(sql.slice(start));
  return arms;
};

/** Each stream's WHERE in the resolved search, or null for an unexpected shape. */
const resolvedArms = (sql: string): { stream: string; where: string }[] | null => {
  const arms = unionArms(sql).map((arm) => arm.match(RESOLVED_ARM));
  if (arms.some((arm) => !arm)) return null;
  return arms.map((arm) => ({ stream: unquoteStream(arm![1]), where: (arm![2] ?? "").trim() }));
};

/**
 * A row count the alert can save: `SELECT *` is refused by the form, and count(*)
 * returns one row even at 0, so the threshold sits in HAVING (as in fromTraces).
 */
const countSql = (streamName: string, where: string): string =>
  `SELECT count(*) AS matches FROM ${quoteStream(streamName)}${where ? ` WHERE ${where}` : ""} HAVING count(*) >= 1`;

/** One stream's alert query: its WHERE drawn when the builder can, else counted; both fire on one match. */
const streamQuery = (stream: string, where: string, filter: string): AlertPrefillStreamQuery => {
  const conditions = filter ? filterConditions(where) : null;
  return conditions
    ? { queryType: "custom", conditions, triggerThreshold: 1, triggerOperator: ">=" }
    : {
        queryType: "sql",
        sql: countSql(stream, where),
        triggerThreshold: 1,
        triggerOperator: ">=",
      };
};

export const buildPrefillFromLogs = (input: LogsPrefillInput): AlertPrefill => {
  const warnings: AlertPrefillWarning[] = [];

  const streams = input.streamNames?.filter(Boolean) ?? [];

  if (!streams.length) {
    warnings.push(warn("noStream", "blocking"));
  }

  // In SQL mode the editor content IS the query. Otherwise it is a WHERE
  // fragment: the builder draws it when it can, else it becomes a count over the
  // resolved filter — say so, because the query will not look like what was typed.
  const filter = input.heldFilterDropped ? "" : (input.rawQuery ?? "").trim();
  let sql = ((input.sqlMode ? input.rawQuery : input.resolvedSql) ?? "").trim();
  // Logs rewrites the typed filter per stream (_stream_name, mapped fields) and leaves
  // out a stream that lacks a filter field, so each stream alerts on its own arm only.
  const arms = input.sqlMode ? null : resolvedArms(stripDisplayOnlyClauses(sql).sql);
  const perStream = streams.flatMap((stream) => {
    const arm = arms?.find((candidate) => candidate.stream === stream);
    return arm ? [{ stream, query: streamQuery(stream, arm.where, filter) }] : [];
  });
  // With one stream and no readable arm, a typed filter the builder draws as is is still safe.
  const typedConditions =
    !input.sqlMode && !perStream.length && streams.length === 1 ? filterConditions(filter) : null;
  if (typedConditions) {
    perStream.push({
      stream: streams[0],
      query: {
        queryType: "custom",
        conditions: typedConditions,
        triggerThreshold: 1,
        triggerOperator: ">=",
      },
    });
  }
  if (!input.sqlMode && streams.length && !perStream.length) {
    // The template stays in `sql`, so the form never receives a query no stream runs.
    warnings.push(warn("unresolvedQuery", "blocking"));
  }

  const candidates = input.sqlMode || !perStream.length ? streams : perStream.map((p) => p.stream);
  const streamName = candidates[0] ?? "";
  const chosen = perStream[0]?.query;
  const conditions = chosen?.conditions ?? null;
  if (chosen) sql = chosen.sql ?? "";
  if (input.heldFilterDropped) {
    warnings.push(warn("heldFilterDropped", "warning"));
  } else if (!input.sqlMode && filter && !conditions) {
    warnings.push(warn("convertedToSql", "info"));
  }

  // Time bucketing produces one row per bucket; an alert evaluates a single
  // window, so the row count would be the bucket count and the threshold
  // meaningless. Refuse rather than create an alert that quietly misfires.
  if (sql && hasHistogramBucketing(sql)) {
    warnings.push(warn("histogramNotSupported", "blocking"));
  }

  const stripped = stripDisplayOnlyClauses(sql);
  sql = stripped.sql;
  warnings.push(...stripped.warnings);
  if (input.sqlMode && SELECT_STAR.test(sql)) warnings.push(warn("selectStarInSql", "warning"));

  const multiStream = input.sqlMode ? !!sql && readsMultipleStreams(sql) : candidates.length > 1;
  if (multiStream) {
    warnings.push(warn("joinSingleStream", "warning", { stream: streamName }));
  }

  // An alert with no filter fires on literally every record in the stream.
  // Legitimate occasionally, a mistake usually — either way, say it out loud.
  if (!(input.rawQuery ?? "").trim() || input.heldFilterDropped) {
    warnings.push(warn("broadMatch", "warning"));
  }

  if (input.hasResults === false) {
    warnings.push(warn("noResults", "info"));
  }

  const vrl = input.transformType === "function" ? input.vrl?.trim() || null : null;
  if (vrl) {
    warnings.push(warn("savedFunctionCopied", "info"));
  }

  const { minutes, warnings: rangeWarnings } = periodMinutesFromRange(input.datetime);
  warnings.push(...rangeWarnings);

  // A GROUP BY query already aggregates; surface the aggregate's alias so the
  // form can offer a threshold on the number rather than on the row count.
  const aggregateAlias = sql ? firstAggregateAlias(sql) : null;

  return {
    version: ALERT_PREFILL_VERSION,
    source: "logs",
    sourceLabel: streamName || "logs",
    name: `Alert_from_${sanitizeAlertNamePart(streamName, "logs")}`,
    streamType: input.streamType || "logs",
    streamName,
    // Each candidate carries its own query, so picking another stream in the dialog swaps both.
    streamCandidates: candidates.map((name) => ({
      name,
      type: input.streamType || "logs",
      ...(perStream.length > 1
        ? { query: perStream.find((entry) => entry.stream === name)!.query }
        : {}),
    })),
    // Both drawn and counted filters fire on the first match, so they alert alike.
    ...(conditions
      ? { queryType: "custom" as const, conditions, triggerThreshold: 1, triggerOperator: ">=" }
      : {
          queryType: "sql" as const,
          sql,
          ...(chosen ? { triggerThreshold: 1, triggerOperator: ">=" } : {}),
        }),
    vrlFunction: vrl,
    periodMinutes: minutes,
    timezone: input.timezone,
    warnings,
    meta: {
      sqlMode: input.sqlMode,
      aggregateAlias,
    },
  };
};
