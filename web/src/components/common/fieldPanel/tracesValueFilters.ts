// Copyright 2026 OpenObserve Inc.

import type useTraces from "@/composables/useTraces";
import { SPAN_KIND_MAP } from "@/utils/traces/constants";
import { escapeSingleQuotes } from "@/utils/queryUtils";
import { hasOwnCondition } from "@/utils/traces/tracesSql";
import { emptyValueConditions, mayHoldEmptyString } from "@/utils/logs/breakdownFilter";
import {
  cellKeyValue,
  cellValueKey,
  collapseBlankRow,
  matchesNull,
} from "@/utils/query/fieldValueKeys";
import { quoteSqlIdentifierIfNeeded } from "@/utils/query/sqlIdentifiers";
import { stripCommentLines } from "@/utils/query/sqlComments";
import { maxParenDepth, SQL_PARSE_MAX_DEPTH } from "@/utils/query/sqlComplexity";
import {
  collectActiveValues,
  columnName,
  isOwnFieldGroup,
  pickFilterValue,
  type ActiveFilterValues,
  type FieldOfOperand,
} from "./activeFilterValues";
import { isNullValue, joinValueConditions } from "./valueFilterExpression";

// Shared by the Traces field list and the result tables' Include / Exclude, so both write the same condition.

const EMPTY_FILTERS: ActiveFilterValues = { include: {}, exclude: {} };

const JSON_GET_FUNCTIONS = new Set([
  "json_get_str",
  "json_get_int",
  "json_get_float",
  "json_get_bool",
]);

/** Includes OR together, excludes AND together; a single value needs no parentheses. `keepMissing` lets an exclusion keep spans without the field. */
export const buildTracesValueFilter = (
  fieldName: string,
  include: string[],
  exclude: string[],
  fieldType?: string,
  keepMissing = false,
): string => {
  const name = quoteSqlIdentifierIfNeeded(fieldName);
  // A cell's key is its exact value: a null cell checks null alone, an empty one '' alone.
  const condition = (op: "=" | "!=") => (key: string) => {
    const value = cellKeyValue(key);
    if (value === null || (value === "" && !mayHoldEmptyString(fieldType))) {
      return `${name} ${op === "=" ? "is" : "is not"} null`;
    }
    return `${name}${op}'${escapeSingleQuotes(value)}'`;
  };
  // The values stream keys "" and missing alike as the missing-value key, so that row matches both.
  const missing = (mode: "include" | "exclude") => {
    const conditions = emptyValueConditions(fieldName, mode, quoteSqlIdentifierIfNeeded, fieldType);
    const joined = conditions.join(mode === "include" ? " or " : " and ");
    return conditions.length > 1 ? `(${joined})` : joined;
  };
  const included = collapseBlankRow(include).map((value) =>
    isNullValue(value) ? missing("include") : condition("=")(value),
  );
  const excluded = collapseBlankRow(exclude).map((value) =>
    isNullValue(value) ? missing("exclude") : condition("!=")(value),
  );
  const isNullPick = (key: string) =>
    matchesNull(key) || (cellKeyValue(key) === "" && !mayHoldEmptyString(fieldType));
  const keepsNull = include.length
    ? include.some(matchesNull)
    : keepMissing && !exclude.some(isNullPick);
  return joinValueConditions(
    included,
    excluded,
    "lower",
    keepsNull ? `${name} is null` : undefined,
  );
};

/** Click-to-filter writes a field stored in _all as json_get_*(_all, 'field'), so it is read back by that name. */
export const tracesFilterField =
  (allColumn: string): FieldOfOperand =>
  (operand) => {
    if (operand.type === "column_ref") return columnName(operand.column);
    if (operand.type !== "function") return null;
    const call = operand as {
      name?: { name?: { value?: unknown }[] };
      args?: { value?: { type?: string; column?: unknown; value?: unknown }[] };
    };
    const fn = String(call.name?.name?.[0]?.value ?? "").toLowerCase();
    const [column, key] = call.args?.value ?? [];
    if (!JSON_GET_FUNCTIONS.has(fn) || column?.type !== "column_ref") return null;
    if (columnName(column.column) !== allColumn) return null;
    return typeof key?.value === "string" ? key.value : null;
  };

type TracesSearchObj = ReturnType<typeof useTraces>["searchObj"];

// The parsed WHERE of the filter text when SQL Mode is off; null when it is empty or does not parse.
const filterWhere = (
  searchObj: TracesSearchObj,
  parse: (sql: string) => { where?: unknown } | null | undefined,
  streamName: string,
): unknown => {
  const where = searchObj.data.editorValue?.trim();
  if (!where) return null;
  try {
    return parse(`SELECT * FROM "${streamName || "stream"}" WHERE ${where}`)?.where ?? null;
  } catch {
    return null;
  }
};

/**
 * The values each field is filtered to or away from: in SQL mode only the conditions the panel wrote (typed ones are the user's), else the parsed filter.
 * A null or '' cell's pick reads apart from the blank row, which is null with ''.
 */
export const readTracesActiveFilters = (
  searchObj: TracesSearchObj,
  parse: (sql: string) => { where?: unknown } | null | undefined,
  allColumn: string,
  streamName: string,
): ActiveFilterValues => {
  if (searchObj.meta.sqlMode) {
    const sql = String(searchObj.data.editorValue ?? "");
    const result: ActiveFilterValues = { include: {}, exclude: {} };
    for (const [field, own] of Object.entries(searchObj.data.stream.sqlFieldConditions ?? {})) {
      if (hasOwnCondition(sql, own.text)) {
        result[own.exclude ? "exclude" : "include"][field] = [...own.values];
      }
    }
    return result;
  }
  const where = filterWhere(searchObj, parse, streamName);
  if (!where) return EMPTY_FILTERS;
  return collectActiveValues(where, tracesFilterField(allColumn), (name) =>
    tracesFieldType(searchObj, name),
  );
};

// The Traces tab lists a trace when any one span matches, so keeping spans without the field there would exclude nothing.
const listsSpans = (searchObj: TracesSearchObj) => searchObj.meta.searchMode === "spans";

/** The field's type as the field list knows it, which decides whether its blank row also matches ''. */
export const tracesFieldType = (searchObj: TracesSearchObj, name: string): string | undefined => {
  const field = (
    (searchObj.data.stream.selectedStreamFields ?? []) as Record<string, unknown>[]
  ).find((row) => !row.label && String(row.name) === name);
  return field ? String(field.dataType ?? field.type ?? "") : undefined;
};

/** Writes one field's picked values as its whole condition, replacing the one already there. */
export const writeTracesValueFilters = (
  searchObj: TracesSearchObj,
  name: string,
  include: string[],
  exclude: string[],
) => {
  // The search bar rewrites only the one SQL condition the panel wrote for the field.
  if (searchObj.meta.sqlMode) {
    const excluded = include.length === 0 && exclude.length > 0;
    searchObj.data.stream.sqlFieldFilter = {
      field: name,
      values: [...(excluded ? exclude : include)],
      exclude: excluded,
    };
    return;
  }
  const filter = buildTracesValueFilter(
    name,
    include,
    exclude,
    tracesFieldType(searchObj, name),
    listsSpans(searchObj),
  );
  if (!filter) return;
  searchObj.data.stream.addToFilterMode = "replace";
  searchObj.data.stream.addToFilter = filter;
};

/** A result cell's Include or Exclude on the Traces page, merged into the field's condition as a field-list pick would write it. */
export const addTracesCellFilter = (
  searchObj: TracesSearchObj,
  parser: { astify: (sql: string) => unknown } | null | undefined,
  allColumn: string,
  field: string,
  value: string,
  action: "include" | "exclude",
) => {
  const parse = (sql: string) => {
    const text = stripCommentLines(sql);
    if (maxParenDepth(text) > SQL_PARSE_MAX_DEPTH) return null;
    return parser?.astify(text) as { where?: unknown } | null | undefined;
  };
  const streamName = searchObj.data.stream.selectedStream?.value ?? "";
  const active = readTracesActiveFilters(searchObj, parse, allColumn, streamName);
  const picked = !!active.include[field]?.length || !!active.exclude[field]?.length;
  // Replacing would also drop a typed condition such as a range, or one under a NOT or beside another field,
  // so the cell adds its own unless the field's picks are a condition of their own.
  const own =
    picked &&
    isOwnFieldGroup(filterWhere(searchObj, parse, streamName), field, tracesFilterField(allColumn));
  if (!searchObj.meta.sqlMode && !own) {
    const filter = buildTracesValueFilter(
      field,
      action === "include" ? [value] : [],
      action === "exclude" ? [value] : [],
      tracesFieldType(searchObj, field),
      listsSpans(searchObj),
    );
    if (!filter) return;
    searchObj.data.stream.addToFilterMode = "append";
    searchObj.data.stream.addToFilter = filter;
    return;
  }
  const { include, exclude } = pickFilterValue(active, field, value, action);
  writeTracesValueFilters(searchObj, field, include, exclude);
};

/** The key a result cell's value picks: its exact value (a missing cell arrives as null or the text "null"), span_kind shows its label. */
export const tracesCellValueKey = (field: string, value: unknown, fieldType?: string): string => {
  const key = cellValueKey(value === "null" ? null : value, fieldType);
  return field === "span_kind" ? (SPAN_KIND_MAP[key] ?? key) : key;
};
