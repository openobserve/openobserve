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

import {
  BUCKET_LABEL,
  QUANTILE_OF,
  VALUE_AGGS,
  buildEventFill,
  buildMetricFill,
  compareRule,
  compareSql,
  promqlAgg,
  type HistogramSiblings,
  type IntentFill,
  type IntentId,
  type IntentSlots,
} from "./alertIntents";
import { promqlByLabels } from "./queryGroupLabels";

interface SavedAggregation {
  function?: string;
  group_by?: readonly (string | null)[] | null;
  multi_alert?: boolean;
  having?: { column?: string } | null;
}

/** The parts of the alert form a starter's sentence stands for. */
export interface SavedQuery {
  streamType: string;
  stream: string;
  realTime: boolean;
  /** The builder's aggregation is on; off, the form may still hold an old one. */
  aggregated: boolean;
  periodMinutes: number;
  query?: {
    type?: string;
    conditions?: unknown;
    sql?: string | null;
    promql?: string | null;
    promql_multi_alert?: boolean | null;
    promql_rule_mode?: boolean | null;
    vrl_function?: string | null;
    multi_time_range?: readonly { offSet?: string }[] | null;
    aggregation?: SavedAggregation | null;
  } | null;
  trigger?: { operator?: string; threshold?: unknown } | null;
  forecast?: unknown;
  counter?: boolean;
  bucket?: boolean;
  histogram?: HistogramSiblings;
}

export interface SavedStarter {
  slots: IntentSlots;
  fill: IntentFill;
}

type Filter = Pick<IntentSlots, "field" | "values">;

/** The filter as the sentence's "field is value(s)"; undefined when it says more than that. */
function simpleFilter(tree: unknown): Filter | undefined {
  if (!tree || !Object.keys(tree).length) return {};
  const items = (tree as { conditions?: unknown }).conditions;
  // An older filter shape the form did not convert still filters.
  if (!Array.isArray(items)) return undefined;
  if (!items.length) return {};
  const [item] = items as Record<string, unknown>[];
  // A case rule has no place in the sentence.
  if (items.length > 1 || item.conditions || item.ignore_case || item.case_insensitive)
    return undefined;
  const { column, operator, value } = item;
  const many = operator === "in" && Array.isArray(value);
  if (!column || (operator !== "=" && !many)) return undefined;
  const values = (many ? (value as unknown[]) : [value]).map((v) => String(v ?? ""));
  return values.length && values.every((v) => v !== "")
    ? { field: String(column), values }
    : undefined;
}

const comparesLastWeek = (q: NonNullable<SavedQuery["query"]>) =>
  q.multi_time_range?.length === 1 && q.multi_time_range[0].offSet === "1w";

const SQL_TEXT = "'[^']*(?:''[^']*)*'";
// No two parts can match the same text, so a long value never makes it backtrack.
const COMPARE_FILTER = new RegExp(
  `FILTER \\(WHERE "([^"]+(?:""[^"]*)*)" (?:= |IN \\()(${SQL_TEXT}(?:, ${SQL_TEXT})*)\\)`,
);
const compareFilter = (sql: string): Filter => {
  const [, field, list] = COMPARE_FILTER.exec(sql) ?? [];
  if (!field) return {};
  return {
    field: field.replace(/""/g, '"'),
    values: [...list.matchAll(/'([^']*(?:''[^']*)*)'/g)].map((m) => m[1].replace(/''/g, "'")),
  };
};

/**
 * The starter whose sentence says everything a saved query does; null when any part of it would go unsaid,
 * so the builder or the editor shows it instead.
 */
export function savedStarter(saved: SavedQuery): SavedStarter | null {
  const q = saved.query ?? {};
  const metrics = saved.streamType === "metrics";
  const events = (intent: IntentId, slots: IntentSlots): SavedStarter => ({
    slots,
    fill: buildEventFill(intent, slots, { stream: saved.stream, id: () => "" }),
  });
  const metric = (intent: IntentId, slots: IntentSlots): SavedStarter => ({
    slots,
    fill: buildMetricFill(
      intent,
      {
        ...slots,
        metric: saved.stream,
        counter: saved.counter,
        bucket: saved.bucket,
        histogram: saved.histogram,
      },
      { periodMinutes: saved.periodMinutes },
    ),
  });

  // The sentence shows no row or series limit, so only the one the starter writes may go unsaid.
  const firesOnOneRow = saved.trigger?.operator === ">=" && Number(saved.trigger?.threshold) === 1;

  if (q.type === "promql") {
    if (!metrics || saved.realTime || q.promql_rule_mode || saved.forecast || !firesOnOneRow)
      return null;
    const intent = saved.bucket ? "percentile" : "metricAbove";
    const groups = promqlByLabels(q.promql ?? "").filter((g) => g !== BUCKET_LABEL);
    const agg = promqlAgg(q.promql, intent);
    if (!agg || !!q.promql_multi_alert !== groups.length > 0) return null;
    const starter = metric(intent, { agg, groups });
    return starter.fill.values["query_condition.promql"] === q.promql ? starter : null;
  }

  if (q.type === "sql") {
    const rule = compareRule(q.vrl_function);
    if (metrics || saved.realTime || !rule || !firesOnOneRow || !comparesLastWeek(q)) return null;
    const slots = { ...compareFilter(q.sql ?? ""), factor: rule.factor };
    return compareSql(saved.stream, slots) === q.sql ? events("compareLastWeek", slots) : null;
  }

  if (q.type !== "custom" || q.vrl_function?.trim() || q.multi_time_range?.length) return null;
  const filter = simpleFilter(q.conditions);
  if (!filter) return null;
  if (saved.realTime) return metrics || saved.aggregated ? null : events("anyEvent", filter);
  if (!saved.aggregated) {
    // An empty builder over a stored query may have meant that query, so the mode row stays in sight.
    const otherQuery = !filter.field && !!(q.sql?.trim() || q.promql?.trim());
    return metrics || otherQuery ? null : events("countWhere", filter);
  }

  const { function: agg = "", having, group_by, multi_alert } = q.aggregation ?? {};
  const groups = (group_by ?? []).filter((g): g is string => !!g);
  // The sentence's groups each alert on their own; a limit on how many groups match has no words in it.
  if (!!multi_alert !== groups.length > 0) return null;
  if (metrics) {
    const known = (VALUE_AGGS as readonly string[]).includes(agg) && having?.column === "value";
    return known && !filter.field && !saved.counter && !saved.bucket
      ? metric("metricAbove", { agg, groups })
      : null;
  }
  if (agg === "count" && groups.length && having?.column === groups[0])
    return events("countWhere", { ...filter, groups });
  return QUANTILE_OF[agg] !== undefined && having?.column && !filter.field
    ? events("percentile", { agg, measure: having.column, groups })
    : null;
}

/** Whether the query still is what the sentence shows; its function, groups and limit are read from the form. */
export function holdsFill(fill: IntentFill, saved: Pick<SavedQuery, "query" | "aggregated">) {
  const q = saved.query ?? {};
  const wrote = (key: string) => fill.values[`query_condition.${key}`];
  if (q.type !== wrote("type")) return false;
  if (q.type === "sql")
    return q.sql === wrote("sql") && !!compareRule(q.vrl_function) && comparesLastWeek(q);
  if (q.type === "promql") return q.promql === wrote("promql");
  const same = (a?: Filter, b?: Filter) => !!a && !!b && JSON.stringify(a) === JSON.stringify(b);
  return (
    saved.aggregated === fill.aggregation &&
    (fill.intent !== "countWhere" || !saved.aggregated || q.aggregation?.function === "count") &&
    same(simpleFilter(q.conditions), simpleFilter(wrote("conditions")))
  );
}
