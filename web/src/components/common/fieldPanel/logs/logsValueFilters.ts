// Copyright 2026 OpenObserve Inc.

import type { SearchObject } from "@/composables/useLogs/searchState";
import { filterForParsing } from "@/composables/useLogs/freeTextSearch";
import { quoteSqlIdentifierIfNeeded } from "@/utils/query/sqlIdentifiers";
import { emptyValueConditions, emptyValueFieldType } from "@/utils/logs/breakdownFilter";
import {
  cellKeyValue,
  cellValueKey,
  collapseBlankRow,
  matchesNull,
} from "@/utils/query/fieldValueKeys";
import { hasFieldCondition } from "@/plugins/logs/filterUtils";
import {
  collectActiveValues,
  fieldOperands,
  isOwnFieldGroup,
  pickFilterValue,
  type ActiveFilterValues,
} from "../activeFilterValues";
import { isNullValue, joinValueConditions } from "../valueFilterExpression";
import type { ValueFilterMode } from "../fieldPanel.types";

// Shared by the Logs field list and the result rows' Include / Exclude, so both write the same condition.

type ParseSql = (sql: string) => { where?: unknown } | null | undefined;

/** One value's condition as the Logs page writes it for the field's type. */
export type LogsFilterExpression = (
  field: string | number,
  value: string | number | boolean | null | undefined,
  action: string,
) => string;

const EMPTY_FILTERS: ActiveFilterValues = { include: {}, exclude: {} };

/** The names the non-SQL filter text can use as fields: the selected streams and their fields. */
export const logsFilterFieldNames = (searchObj: SearchObject): Set<string> =>
  new Set<string>([
    ...searchObj.data.stream.selectedStream,
    ...searchObj.data.stream.selectedStreamFields.map((field: { name: string }) => field.name),
  ]);

type ParsedFilter = {
  where?: unknown;
  from?: { table?: unknown; as?: unknown }[] | null;
  _next?: unknown;
};

/** The field's type as the Logs page knows it, which decides whether a blank value also matches ''. */
const logsFieldType = (searchObj: SearchObject, name: string): string | undefined =>
  emptyValueFieldType(
    name,
    searchObj.data.stream.selectedStreamFields.find(
      (f: { name: string; dataType?: string }) => f.name === name,
    )?.dataType,
    searchObj.data.streamResults?.list ?? [],
    searchObj.data.stream.selectedStream,
  );

// The query as SQL, so its WHERE can be read; null when it does not parse.
const parseLogsQuery = (
  searchObj: SearchObject,
  parse: ParseSql,
  fieldNames: ReadonlySet<string>,
): ParsedFilter | null => {
  const query = searchObj.data.query;
  if (!query) return null;
  try {
    const sql = searchObj.meta.sqlMode
      ? query
      : `select * from stream where ${filterForParsing(query, fieldNames)}`;
    return (parse(sql) as ParsedFilter | null | undefined) ?? null;
  } catch {
    // A half-typed filter has no checked values.
    return null;
  }
};

// Read exactly, so a null or '' cell's pick is told apart from the blank row, which is null with ''.
const readActive = (searchObj: SearchObject, parsed: ParsedFilter | null): ActiveFilterValues =>
  parsed?.where
    ? collectActiveValues(parsed.where, undefined, (f) => logsFieldType(searchObj, f))
    : EMPTY_FILTERS;

/** The values each field is filtered to or away from in the current query. */
export const readLogsActiveFilters = (
  searchObj: SearchObject,
  parse: ParseSql,
  fieldNames: ReadonlySet<string> = logsFilterFieldNames(searchObj),
): ActiveFilterValues => readActive(searchObj, parseLogsQuery(searchObj, parse, fieldNames));

/** One field's picked values as its whole condition, or "" when no value gives one. */
export const buildLogsValueFilter = (
  searchObj: SearchObject,
  filterExpression: LogsFilterExpression,
  name: string,
  include: string[],
  exclude: string[],
): string => {
  const quote = (field: string) =>
    searchObj.meta.sqlMode === true ? quoteSqlIdentifierIfNeeded(field) : field;
  // The values stream keys "" and missing alike as the missing-value key, so that row matches both; a cell's key is its exact value.
  const conditionsFor = (value: string, mode: ValueFilterMode): string[] =>
    isNullValue(value)
      ? emptyValueConditions(name, mode, quote, logsFieldType(searchObj, name))
      : [filterExpression(name, cellKeyValue(value), mode)];
  const expressionsFor = (values: string[], mode: ValueFilterMode): string[] =>
    values.flatMap((value) => conditionsFor(value, mode)).filter(Boolean);
  const included = expressionsFor(collapseBlankRow(include), "include");
  const excluded = expressionsFor(collapseBlankRow(exclude), "exclude");
  if (!included.length && !excluded.length) return "";
  // `f != 'v'` drops a row without the field, so an exclusion lets null through unless null is itself excluded or not included; `is not true` already does.
  const keepsNull = include.length
    ? include.some(matchesNull)
    : !exclude.some(matchesNull) && logsFieldType(searchObj, name)?.toLowerCase() !== "boolean";
  return joinValueConditions(
    included,
    excluded,
    "upper",
    keepsNull ? `${quote(name)} is null` : undefined,
  );
};

// The search bar swaps the field's condition by its text, so a query it cannot swap that way takes the cell's condition ANDed on.
const canReplace = (
  searchObj: SearchObject,
  parsed: ParsedFilter | null,
  name: string,
): boolean => {
  if (!parsed?.where || !isOwnFieldGroup(parsed.where, name, undefined, true)) return false;
  if (!hasFieldCondition(searchObj.data.query, name)) return false;
  if (!searchObj.meta.sqlMode) return true;
  // The picks come from the first UNION branch, but the swap lands in every branch.
  if (parsed._next) return false;
  // With a join or an alias, or a qualifier the search bar does not write, a swap could land on another table's condition.
  const from = parsed.from ?? [];
  if (from.length !== 1 || from[0].as) return false;
  const qualifiers = fieldOperands(parsed.where, name).map(
    (ref) => (ref as { table?: unknown }).table,
  );
  return !qualifiers.some((table) => table && table !== from[0].table);
};

/** A result row's Include or Exclude on the Logs page, merged into the field's picked values as a field-list pick would write it. */
export const addLogsCellFilter = (
  searchObj: SearchObject,
  parse: ParseSql,
  filterExpression: LogsFilterExpression,
  field: string | number,
  value: string | number | boolean | null | undefined,
  action: "include" | "exclude",
) => {
  const name = String(field);
  const key = cellValueKey(value, logsFieldType(searchObj, name));
  const parsed = parseLogsQuery(searchObj, parse, logsFilterFieldNames(searchObj));
  const active = readActive(searchObj, parsed);
  const picked = !!active.include[name]?.length || !!active.exclude[name]?.length;
  // Replacing would also drop a typed condition such as a range, so with no picked values the row adds its own.
  const replace = picked && canReplace(searchObj, parsed, name);
  const { include, exclude } = replace
    ? pickFilterValue(active, name, key, action)
    : { include: action === "include" ? [key] : [], exclude: action === "exclude" ? [key] : [] };
  const filter = buildLogsValueFilter(searchObj, filterExpression, name, include, exclude);
  if (!filter) return;
  searchObj.data.stream.addToFilterMode = replace ? "replace" : "append";
  searchObj.data.stream.addToFilter = filter;
};
