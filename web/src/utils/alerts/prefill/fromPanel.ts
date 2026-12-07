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
 * Dashboard / metrics-explorer panel → AlertPrefill.
 *
 * Replaces the two hand-rolled payload builders that used to live in
 * PanelContainer.vue and usePanelActions.ts. Pure and synchronous (invariant 5):
 * the one piece that genuinely needs the async SQL parser — injecting a HAVING
 * clause into a SQL panel query, raw or built — is carried as `meta.sqlHaving` and applied
 * by the consumer, which already owns the parser.
 */

import {
  ALERT_PREFILL_VERSION,
  type AlertPrefill,
  type AlertPrefillQueryChoice,
  type AlertPrefillStreamCandidate,
  type AlertPrefillWarning,
} from "@/ts/interfaces/alertPrefill";
import {
  PANEL_TYPE_LABEL_KEYS,
  sanitizeAlertNamePart,
  periodMinutesFromRange,
  warn,
} from "../alertPrefill";
import { formulaLeafRefs, isFormulaQuery, queryRefs } from "@/utils/dashboard/promql/formula";
import { placeholderNamesIn } from "@/utils/dashboard/variables/variablesUtils";
import { selectorMetricNames } from "@/utils/dashboard/exemplars/exemplarPlacement";

/** Panel types whose shape has no meaningful row count to alert on: the ones the warning has a label for. */
const UNSUPPORTED_PANEL_TYPES = Object.keys(PANEL_TYPE_LABEL_KEYS);

/** The parts of a dashboard panel query the alert adapters read. */
export interface PanelQueryShape {
  query?: string;
  customQuery?: boolean;
  fields?: { stream?: string; y?: { alias?: string; column?: string }[] };
  config?: { formula?: string; hide?: boolean };
}

export interface PanelPrefillInput {
  panelTitle?: string;
  panelId?: string;
  panelType?: string;
  queries?: any[];
  queryType?: string;
  /** The panel query to alert on; the first when absent. */
  queryIndex?: number;
  /** Offered in the confirm dialog when the user has to pick the query. */
  queryChoices?: AlertPrefillQueryChoice[];
  /** The chosen query with dashboard variables already substituted — preferred over its raw text. */
  executedQuery?: string;
  /** The panel's executed metadata, which gives a formula's inputs their resolved text. */
  metadataQueries?: any[];
  timeRange?: {
    value_type?: string;
    relative_value?: number;
    relative_period?: string;
    startTime?: number;
    endTime?: number;
    /** A rendered panel's window. */
    start_time?: Date | null;
    end_time?: Date | null;
  };
  /** Wall-clock time in ms; a Date-pair window ending this close to it was a relative range. */
  now?: number;
  /** Threshold picked off the chart (context-menu flow). */
  threshold?: number;
  condition?: "above" | "below";
  /** Y-axis column the threshold applies to, extracted at the call site. */
  yAxisColumn?: string | null;
  timezone?: string;
}

/** Microseconds since the epoch exceed this; milliseconds do not until the year 5138. */
const MIN_EPOCH_MICROS = 1e14;

/** A rendered window ending within this of now was a relative ("last N") range. */
const ROLLING_END_TOLERANCE_MICROS = 5 * 60_000_000;

// Dashboards build these Dates from µs epochs, the Explorer from ms.
export const dateToMicros = (date: Date): number => {
  const value = date.getTime();
  return value > MIN_EPOCH_MICROS ? value : value * 1000;
};

/** The dashboard time range uses its own vocabulary; map it onto the shared one. */
const toPrefillRange = (timeRange: PanelPrefillInput["timeRange"], nowMs: number) => {
  if (!timeRange) return null;

  if (timeRange.start_time instanceof Date && timeRange.end_time instanceof Date) {
    const startTime = dateToMicros(timeRange.start_time);
    const endTime = dateToMicros(timeRange.end_time);
    if (Math.abs(nowMs * 1000 - endTime) <= ROLLING_END_TOLERANCE_MICROS && endTime > startTime) {
      const minutes = Math.max(1, Math.round((endTime - startTime) / 60_000_000));
      return { type: "relative" as const, relativeTimePeriod: `${minutes}m` };
    }
    return { type: "absolute" as const, startTime, endTime };
  }

  if (timeRange.value_type === "relative") {
    const value = timeRange.relative_value || 15;
    const unit = (timeRange.relative_period || "Minutes").toLowerCase();
    const suffix = unit.startsWith("hour")
      ? "h"
      : unit.startsWith("day")
        ? "d"
        : unit.startsWith("week")
          ? "w"
          : "m";
    return { type: "relative" as const, relativeTimePeriod: `${value}${suffix}` };
  }

  return {
    type: "absolute" as const,
    startTime: timeRange.startTime,
    endTime: timeRange.endTime,
  };
};

/**
 * Map a query-builder panel's fields onto the alert's aggregation block. Only
 * applies to built (non-custom) SQL queries — a custom query is opaque to us.
 */
const aggregationFromFields = (fields: any) => {
  if (!fields) return null;

  const groupBy = (fields.x ?? []).map((x: any) => x.alias || x.column).filter(Boolean);
  const yField = fields.y?.[0];

  if (!groupBy.length && !yField?.aggregationFunction) return null;

  return {
    group_by: groupBy,
    function: (yField?.aggregationFunction || "count").toLowerCase(),
    having: {
      column: yField ? yField.alias || yField.column : "",
      operator: ">=",
      value: 1,
    },
  };
};

/**
 * Panel filters come in two shapes, and both are live: dashboard schema v5+
 * stores a group object (`{ filterType: "group", conditions: [...] }`, possibly
 * nested), while pre-v5 panels — and metrics-explorer style callers — still hand
 * over a flat array. Reading only the array shape is what made every v5 panel
 * throw here, taking the whole "create alert" click with it.
 *
 * Alert conditions are one flat AND list, so nested groups are flattened.
 */
const flattenPanelFilters = (filter: any): any[] => {
  if (!filter) return [];
  if (Array.isArray(filter)) return filter;

  return (filter.conditions ?? []).flatMap((condition: any) =>
    condition?.filterType === "group" ? flattenPanelFilters(condition) : [condition],
  );
};

/** List-type panel filters map cleanly onto alert conditions; nothing else does. */
const conditionsFromFilters = (fields: any, makeId: () => string) => {
  const conditions = flattenPanelFilters(fields?.filter)
    .filter((f: any) => f?.type === "list" && f.values?.length)
    .map((f: any) => ({
      filterType: "condition",
      column: f.column,
      operator: "=",
      value: f.values[0],
      values: [],
      logicalOperator: "AND",
      id: makeId(),
    }));

  if (!conditions.length) return undefined;

  return {
    filterType: "group" as const,
    logicalOperator: "AND",
    groupId: makeId(),
    conditions,
  };
};

// Quoted strings are matched first so a `#` inside a label value survives.
const withoutComments = (text = ""): string =>
  text.replace(
    /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`)|#[^\n]*/g,
    (_, quoted) => quoted ?? "",
  );

/** The metrics a formula's inputs read, once each; an alert needs one of them as its stream. */
const formulaInputStreams = (
  queries: any[],
  formula: string,
  metadataQueries: any[] | undefined,
  self?: string,
): AlertPrefillStreamCandidate[] => {
  const letters = queryRefs(queries);
  const referenced = formulaLeafRefs(queries, formula, self);
  // A code-mode query's `fields.stream` is the editor's inherited pick, not what its text reads.
  const metricsOf = (query: any, i: number): string[] =>
    query?.customQuery === false
      ? [query?.fields?.stream].filter(Boolean)
      : selectorMetricNames(
          withoutComments(executedPanelQuery(metadataQueries, i) || query?.query),
        );
  const names = queries.flatMap((query, i) => {
    const letter = letters[i];
    if (!letter || !referenced.has(letter) || isFormulaQuery(query)) return [];
    return metricsOf(query, i);
  });
  return [...new Set(names)].map((name) => ({ name, type: "metrics" }));
};

/** The metrics a code-mode query's text selects, when its inherited `fields.stream` is not one of them. */
const codeModeStreams = (
  query: PanelQueryShape | undefined,
  text: string,
): AlertPrefillStreamCandidate[] => {
  if (query?.customQuery !== true) return [];
  const names = selectorMetricNames(withoutComments(text));
  const stream = query.fields?.stream;
  if (stream && names.includes(stream)) return [];
  return names.map((name) => ({ name, type: "metrics" }));
};

/** A query with something to alert on: its own text, or a formula over other queries. */
const isAlertableQuery = (query: PanelQueryShape | undefined): boolean =>
  isFormulaQuery(query) || !!query?.query?.trim();

/** The shown queries an alert can target; an empty slot runs nothing, but a lone shown query is kept as is. */
export const alertableQueryIndexes = (queries: PanelQueryShape[], shown: number[]): number[] =>
  shown.length > 1 ? shown.filter((index) => isAlertableQuery(queries[index])) : shown;

/** The executed text of a panel query's current-period window; shifted windows follow the primaries. */
export const executedPanelQuery = (
  metadataQueries: any[] | undefined,
  panelQueryIndex: number,
): string | undefined => {
  const primary = metadataQueries?.find(
    (entry: any) =>
      entry?.panelQueryIndex === panelQueryIndex && !Number(entry?.timeRangeGap?.seconds),
  );
  return (primary ?? metadataQueries?.[panelQueryIndex])?.query || undefined;
};

/** The confirm dialog's choice of query, one per visible panel query. */
export const panelQueryChoices = (
  queries: any[],
  metadataQueries: any[] | undefined,
  visibleIndexes: number[] = queries.map((_, index) => index),
): AlertPrefillQueryChoice[] =>
  visibleIndexes.map((index) => ({
    index,
    tabName: queries[index]?.tabName,
    legend: queries[index]?.config?.promql_legend || undefined,
    ref: queries[index]?.config?.ref || undefined,
    query: executedPanelQuery(metadataQueries, index) ?? queries[index]?.query ?? "",
  }));

/** The input of an outermost `avg|sum|min|max(…)` with no grouping, which folds every series into one;
 * null for any other shape. Per series, each of these is the series itself. */
export const perSeriesPromql = (expr: string): string | null => {
  const masked = expr.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, (m) => " ".repeat(m.length));
  const head = /^\s*(?:avg|sum|min|max)\s*\(/i.exec(masked);
  if (!head) return null;
  let depth = 1;
  for (let i = head[0].length; i < masked.length; i++) {
    if (masked[i] === "(") depth++;
    else if (masked[i] === ")" && --depth === 0) {
      return masked.slice(i + 1).trim() ? null : expr.slice(head[0].length, i).trim() || null;
    }
  }
  return null;
};

/** Dashboard variables of the raw panel query, when the executed query replaced them. */
const substitutedVariables = (rawQuery: unknown, executedQuery: string | undefined): string[] => {
  if (typeof rawQuery !== "string" || !executedQuery || executedQuery.trim() === rawQuery.trim()) {
    return [];
  }
  return placeholderNamesIn(rawQuery).map((name) => `$${name}`);
};

/** A formula's own text has no variables; its referenced inputs, nested formulas included, hold them. */
const formulaInputVariables = (
  queries: any[],
  formula: string,
  metadataQueries: any[] | undefined,
  self?: string,
): string[] => {
  const letters = queryRefs(queries);
  const referenced = formulaLeafRefs(queries, formula, self);
  const names = queries.flatMap((query, i) =>
    letters[i] && referenced.has(letters[i]) && !isFormulaQuery(query)
      ? substitutedVariables(query?.query, executedPanelQuery(metadataQueries, i))
      : [],
  );
  return [...new Set(names)];
};

export const buildPrefillFromPanel = (
  input: PanelPrefillInput,
  makeId: () => string = () => Math.random().toString(36).slice(2),
): AlertPrefill => {
  const warnings: AlertPrefillWarning[] = [];
  const queryIndex = input.queryIndex ?? 0;
  const query = input.queries?.[queryIndex];

  if (input.panelType && UNSUPPORTED_PANEL_TYPES.includes(input.panelType)) {
    warnings.push(warn("unsupportedPanelType", "warning", { type: input.panelType }));
  }

  if (!input.queries?.length) {
    warnings.push(warn("noQueries", "blocking"));
  }

  const isPromql = input.queryType === "promql";
  const sourceQuery = input.executedQuery || query?.query || "";
  const inputStreams = !isPromql
    ? []
    : isFormulaQuery(query)
      ? formulaInputStreams(
          input.queries ?? [],
          query.config.formula,
          input.metadataQueries,
          queryRefs(input.queries ?? [])[queryIndex],
        )
      : codeModeStreams(query, sourceQuery);
  // Raw text from a query that never ran may still hold dashboard variables the evaluator cannot fill.
  if (!input.executedQuery && placeholderNamesIn(sourceQuery).length) {
    warnings.push(warn("unresolvedQuery", "blocking"));
  }
  const fixedVariables =
    isPromql && isFormulaQuery(query)
      ? formulaInputVariables(
          input.queries ?? [],
          query.config.formula,
          input.metadataQueries,
          queryRefs(input.queries ?? [])[queryIndex],
        )
      : substitutedVariables(query?.query, input.executedQuery);
  if (fixedVariables.length) {
    warnings.push(warn("panelVariablesFixed", "info", { variables: fixedVariables.join(", ") }));
  }

  const { minutes, warnings: rangeWarnings } = periodMinutesFromRange(
    toPrefillRange(input.timeRange, input.now ?? Date.now()),
  );
  warnings.push(...rangeWarnings);

  // A built (non-custom) SQL panel carries structured fields we can lift into
  // the alert's aggregation + conditions rather than leaving it as opaque SQL.
  const isBuilt = !isPromql && query?.customQuery === false && !!query?.fields;
  const aggregation = isBuilt ? aggregationFromFields(query.fields) : null;
  const conditions = isBuilt ? conditionsFromFilters(query.fields, makeId) : undefined;

  const hasThreshold = input.threshold !== undefined && !!input.condition;
  const operator = input.condition === "above" ? ">=" : "<=";
  // The form saves a SQL alert's query text and drops its aggregation, so the threshold must live in the HAVING.
  const thresholdInSql = hasThreshold && !isPromql && !!input.yAxisColumn;

  if (hasThreshold && aggregation && !thresholdInSql) {
    aggregation.having.value = input.threshold as number;
    aggregation.having.operator = operator;
  }

  const prefill: AlertPrefill = {
    version: ALERT_PREFILL_VERSION,
    source: "panel",
    sourceLabel: input.panelTitle || "panel",
    name: `Alert_from_${sanitizeAlertNamePart(input.panelTitle, "panel")}`,
    streamType: query?.fields?.stream_type || (isPromql ? "metrics" : "logs"),
    streamName: inputStreams[0]?.name ?? (query?.fields?.stream || ""),
    ...(inputStreams.length > 1 ? { streamCandidates: inputStreams } : {}),
    queryType: isPromql ? "promql" : "sql",
    vrlFunction: query?.vrlFunctionQuery || null,
    aggregation,
    conditions,
    periodMinutes: minutes,
    timezone: input.timezone,
    warnings,
    meta: {
      panelId: input.panelId,
      panelType: input.panelType,
    },
    ...(input.queryChoices ? { queryChoices: input.queryChoices, queryIndex } : {}),
  };

  if (isPromql) {
    prefill.promql = sourceQuery;
    if (hasThreshold) {
      prefill.promqlCondition = {
        column: "value",
        operator,
        value: input.threshold as number,
      };
    }
  } else {
    prefill.sql = sourceQuery;
    // Injecting the HAVING needs the async SQL parser, so the consumer applies it.
    if (thresholdInSql) {
      prefill.meta = {
        ...prefill.meta,
        sqlHaving: {
          column: input.yAxisColumn,
          operator,
          value: input.threshold,
        },
      };
    }
  }

  return prefill;
};
