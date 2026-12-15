import { escapeRegExp } from "lodash-es";
import { splitQuotedString, escapeSingleQuotes } from "@/utils/zincutils";
import functionValidation from "@/components/dashboards/addPanel/dynamicFunction/functionValidation.json";
import { DEFAULT_CAST_TARGET_TYPE, isCastTargetType } from "@/utils/dashboard/castSuggestion";
import { DISTRIBUTION_ROW_LIMIT, isRawValueChart } from "@/utils/dashboard/chartTypeGroups";
import { BOXPLOT_STATS, boxplotStatAlias } from "@/utils/dashboard/boxplotStats";
import {
  heatmapYBucketError,
  heatmapYBucketing,
  heatmapYBucketSql,
  heatmapYRangeSql,
  isNonNumericYField,
  isNumericYField,
} from "@/utils/dashboard/heatmapYAxis";

// Builder y functions that stay per-row, so a raw-value chart can filter on them in WHERE.
const ROW_SCALAR_FUNCTIONS = new Set<string | null>([null, "cast", "try_cast"]);

// The SQL schema each stream type is read from; the backend reads enrichment tables as "enrich".
const STREAM_TYPE_SCHEMA: Record<string, string> = {
  logs: "logs",
  metrics: "metrics",
  traces: "traces",
  enrichment_tables: "enrich",
};

const SCHEMA_STREAM_TYPE: Record<string, string> = Object.fromEntries(
  Object.entries(STREAM_TYPE_SCHEMA).map(([streamType, schema]) => [schema, streamType]),
);

interface BuilderYField {
  type?: string;
  functionName?: string | null;
  isDerived?: boolean;
}

export function buildSQLQueryFromInput(fields: any, defaultStream: any): string {
  // Handle undefined or null fields
  if (!fields) {
    return "";
  }

  // if fields type is raw, return rawQuery
  if (fields.type === "raw") {
    return `${fields?.rawQuery ?? ""}`;
  }

  // Extract functionName and args from the input with fallbacks
  const functionName = fields.functionName;
  const args = Array.isArray(fields.args) ? fields.args : [];

  // Find the function definition based on the functionName
  const selectedFunction = functionValidation.find(
    (fn: any) => fn.functionName === (functionName ?? null),
  );

  // If the function is not found, return empty string instead of throwing
  if (!selectedFunction) {
    return "";
  }

  // Validate the provided args against the function's argument definitions
  const argsDefinition = selectedFunction.args;

  if (!argsDefinition || argsDefinition.length === 0) {
    return `${functionName}()`; // If no args are required, return the function call
  }

  const sqlArgs = [];
  let castTargetType: string | null = null;
  for (let i = 0; i < args.length; i++) {
    // Skip if arg is undefined or null
    if (!args[i]) {
      continue;
    }

    const argValue = args[i]?.value;
    const argType = args[i]?.type;

    if (argValue === undefined || argValue === null) {
      continue;
    }

    // Add the argument to the SQL query
    if (argType === "field") {
      // Handle case where field object might be incomplete
      if (!argValue.field) {
        continue;
      }
      // If the argument type is "field", do not wrap with quotes
      sqlArgs.push(
        argValue.streamAlias
          ? argValue.streamAlias + "." + argValue.field
          : defaultStream
            ? defaultStream + "." + argValue.field
            : argValue.field,
      );
    } else if (argType === "string" || argType === "histogramInterval") {
      // Wrap strings in quotes if they are not already wrapped
      if (typeof argValue === "string" && !argValue.startsWith("'") && !argValue.endsWith("'")) {
        sqlArgs.push(`'${argValue}'`);
      } else {
        sqlArgs.push(argValue);
      }
    } else if (argType === "number") {
      // Add numbers as-is
      sqlArgs.push(argValue);
    } else if (argType === "castType") {
      // A SQL type name, not a value. Held aside rather than pushed so the cast
      // reads it by kind, not by position, and validated so a hand-edited panel
      // cannot put arbitrary text where a type name goes.
      castTargetType = isCastTargetType(argValue) ? argValue : DEFAULT_CAST_TARGET_TYPE;
    } else if (argType === "function") {
      // Recursively build the SQL query for the nested function
      try {
        const nestedFunctionQuery = buildSQLQueryFromInput(argValue, defaultStream);
        if (nestedFunctionQuery) {
          sqlArgs.push(nestedFunctionQuery);
        }
      } catch (error) {
        // If nested function fails, just skip this argument
        continue;
      }
    } else {
      // Skip unsupported argument types instead of throwing
      continue;
    }
  }

  // If no valid arguments were found, return minimal query
  if (sqlArgs.length === 0 && argsDefinition.length > 0) {
    return "";
  }

  // Special handling for specific functions
  switch (functionName) {
    case "count-distinct":
      return `count(distinct(${sqlArgs.join(", ")}))`;
    case "p50":
      return `approx_percentile_cont(${sqlArgs.join(", ")}, 0.5)`;
    case "p90":
      return `approx_percentile_cont(${sqlArgs.join(", ")}, 0.9)`;
    case "p95":
      return `approx_percentile_cont(${sqlArgs.join(", ")}, 0.95)`;
    case "p99":
      return `approx_percentile_cont(${sqlArgs.join(", ")}, 0.99)`;
    case "try_cast":
    case "cast": {
      const castValue = sqlArgs[0];
      if (!castValue) return "";
      // A panel saved without the type argument still casts rather than dropping
      // the column out of SELECT, which would fail silently.
      return `${functionName.toUpperCase()}(${castValue} AS ${
        castTargetType ?? DEFAULT_CAST_TARGET_TYPE
      })`;
    }
  }

  // Construct the SQL query string
  // if the function is not null, return the function call statement
  // else return the first argument(if function is null, always only one argument will be there)
  return functionName
    ? `${functionName}(${sqlArgs.join(", ")})`
    : sqlArgs.length > 0
      ? `${sqlArgs[0]}`
      : "";
}

function buildSQLJoinsFromInput(joins: any[], defaultStream: any, streamType: string): string {
  if (!joins || joins.length === 0) {
    return ""; // No joins, return empty string
  }

  let joinClauses: string[] = [];

  for (const join of joins) {
    const { stream, streamAlias, joinType, conditions } = join;

    if (!stream || !joinType || !conditions || conditions.length === 0) {
      // Invalid join, skip it and continue to the next one
      continue;
    }

    let joinConditionStrings: string[] = [];

    for (const condition of conditions) {
      const { leftField, rightField, operation } = condition;

      if (!leftField?.field || !rightField?.field || !operation) {
        // Invalid condition, skip it and continue to the next one
        continue;
      }

      const leftFieldStr = leftField.streamAlias
        ? `${leftField.streamAlias}.${leftField.field}`
        : defaultStream
          ? `${defaultStream}.${leftField.field}`
          : leftField.field;

      const rightFieldStr = rightField.streamAlias
        ? `${rightField.streamAlias}.${rightField.field}`
        : defaultStream
          ? `${defaultStream}.${rightField.field}`
          : rightField.field;

      joinConditionStrings.push(`${leftFieldStr} ${operation} ${rightFieldStr}`);
    }

    // Skip joins with no valid conditions
    if (joinConditionStrings.length === 0) {
      continue;
    }

    // Combine conditions with logical operators (e.g., AND, OR)
    const joinConditionsSQL = joinConditionStrings.join(" AND ");

    // Construct the JOIN SQL statement
    joinClauses.push(
      `${joinType.toUpperCase()}${joinHead(joinTable(join, streamType), streamAlias ?? defaultStream)}${joinConditionsSQL}`,
    );
  }

  // Only return empty string if there are no valid joins after processing
  if (joinClauses.length === 0) {
    return "";
  }

  return joinClauses.join(" ");
}

// The search request carries only the panel's stream type, so a joined stream of another type names its own.
function joinTable(join: any, streamType: string): string {
  const ownType = joinStreamTypeOf(join, streamType);
  return ownType && ownType !== streamType
    ? `${STREAM_TYPE_SCHEMA[ownType] ?? ownType}."${join.stream}"`
    : `"${join.stream}"`;
}

// The writer and the reader of a join share this text, so a saved query reads back what was written.
function joinHead(table: string, alias: string): string {
  return ` JOIN ${table} AS ${alias} ON `;
}

/** The stream type a join reads: its own when it has one, else the panel's. */
export function joinStreamTypeOf(join: any, panelStreamType?: string): string | undefined {
  return join?.streamType ?? panelStreamType;
}

/** The stream type behind a stream alias of `query`; no alias means the panel's own stream. */
export function streamTypeOfAlias(query: any, streamAlias?: string | null): string | undefined {
  const join = streamAlias
    ? query?.joins?.find((it: any) => it?.streamAlias === streamAlias)
    : undefined;
  return joinStreamTypeOf(join, query?.fields?.stream_type);
}

/** Gives a join saved without `streamType` (before the server kept it) the stream type its SQL names. */
export function restoreJoinStreamTypes(query: any): void {
  if (!query?.query || query.customQuery) return;
  const schemas = Object.keys(SCHEMA_STREAM_TYPE).join("|");
  for (const join of query.joins ?? []) {
    if (!join?.stream || join.streamType) continue;
    const alias = escapeRegExp(join.streamAlias ?? query.fields?.stream);
    // The SQL parser quotes every identifier when it rewrites a query (starter-pack renames do).
    const head = joinHead(`"?(${schemas})"?\\."${escapeRegExp(join.stream)}"`, `"?${alias}"?`);
    const schema = new RegExp(head).exec(query.query)?.[1];
    if (schema) join.streamType = SCHEMA_STREAM_TYPE[schema];
  }
}

/**
 * Builds a field expression for SQL SELECT clause
 * @param field Field configuration object
 * @param defaultStream Default stream name
 * @returns SQL field expression string
 */
function buildFieldExpression(field: any, defaultStream: any): string {
  const sqlExpr = buildSQLQueryFromInput(field, defaultStream);
  return sqlExpr ? `${sqlExpr} as "${field.alias}"` : "";
}

/**
 * Generalized chart query builder
 * Builds SQL queries for various chart types with consistent JOIN, WHERE, GROUP BY, HAVING, ORDER BY, and LIMIT clauses
 *
 * @param config Configuration object containing:
 *   - selectFields: Array of field objects to select
 *   - groupByFields: Array of fields for GROUP BY clause (optional)
 *   - havingField: Field with having conditions (optional)
 *   - havingFields: Array of fields with having conditions (optional, for multiple HAVING clauses)
 *   - queryData: Query data containing stream, joins, filters, and config
 *   - buildWhereClause: Function to build WHERE clause from filter conditions
 * @returns SQL query string
 */
function buildChartQuery(config: {
  selectFields: any[];
  groupByFields?: any[];
  havingField?: any;
  havingFields?: any[];
  queryData: any;
  dashboardPanelData: any;
}): string {
  const { queryData, dashboardPanelData } = config;
  const stream = queryData.fields.stream;

  // Only use stream alias when joins exist
  const streamAlias = queryData?.joins?.length > 0 ? stream : "";

  // Build SELECT clause
  const selectExpressions: string[] = [];
  for (const fieldConfig of config.selectFields) {
    if (!fieldConfig || !fieldConfig.field) continue;
    const expr = buildFieldExpression(fieldConfig.field, streamAlias);
    if (expr) selectExpressions.push(expr);
  }

  if (selectExpressions.length === 0) {
    return "";
  }

  let query = `SELECT ${selectExpressions.join(", ")}`;

  // FROM clause with JOIN support
  query += ` FROM "${stream}" ${buildSQLJoinsFromInput(
    queryData.joins,
    queryData?.joins?.length ? stream : "",
    queryData.fields.stream_type,
  )}`;

  // WHERE clause
  const filterData = queryData.fields.filter.conditions;
  const whereClause = buildWhereClause(filterData, dashboardPanelData);
  query += whereClause;

  // GROUP BY clause
  if (config.groupByFields && config.groupByFields.length > 0) {
    const groupByAliases = config.groupByFields
      .filter((field: any) => field && !field.isDerived)
      .map((field: any) => field.alias);

    if (groupByAliases.length > 0) {
      query += ` GROUP BY ${groupByAliases.join(", ")}`;
    }
  }

  // HAVING clause - handle both single field and multiple fields
  const havingClauses: string[] = [];

  // Handle single havingField (backward compatibility)
  if (config.havingField) {
    const field = config.havingField;
    if (
      field?.havingConditions?.[0]?.operator &&
      field?.havingConditions?.[0]?.value !== undefined &&
      field?.havingConditions?.[0]?.value !== null &&
      field?.havingConditions?.[0]?.value !== ""
    ) {
      havingClauses.push(
        `${field.alias} ${field.havingConditions[0].operator} ${field.havingConditions[0].value}`,
      );
    }
  }

  // Handle multiple havingFields
  if (config.havingFields && config.havingFields.length > 0) {
    config.havingFields.forEach((field: any) => {
      if (
        field?.havingConditions?.[0]?.operator &&
        field?.havingConditions?.[0]?.value !== undefined &&
        field?.havingConditions?.[0]?.value !== null &&
        field?.havingConditions?.[0]?.value !== ""
      ) {
        havingClauses.push(
          `${field.alias} ${field.havingConditions[0].operator} ${field.havingConditions[0].value}`,
        );
      }
    });
  }

  if (havingClauses.length > 0) {
    query += " HAVING " + havingClauses.join(" AND ");
  }

  // ORDER BY clause
  const orderByArr: string[] = [];
  config.selectFields
    .filter((f: any) => f && f.field && !f.field.isDerived && f.field.sortBy)
    .forEach((f: any) => {
      orderByArr.push(`${f.field.alias} ${f.field.sortBy}`);
    });

  if (orderByArr.length > 0) {
    query += ` ORDER BY ${orderByArr.join(", ")}`;
  }

  // LIMIT clause
  const queryLimit = queryData.config.limit ?? 0;
  if (queryLimit > 0) {
    query += ` LIMIT ${queryLimit}`;
  }

  return query;
}

/**
 * Advanced SQL chart query builder for complex chart types
 * Handles x, y, z, and breakdown fields with chart-type-specific GROUP BY logic
 *
 * @param config Configuration object containing:
 *   - queryData: Query data containing stream, joins, filters, and config
 *   - chartType: Type of chart (e.g., "heatmap", "table", "stacked")
 * @returns SQL query string
 */
export function buildSQLChartQuery(config: {
  queryData: any;
  chartType: string;
  dashboardPanelData: any;
}): string {
  const { queryData, chartType, dashboardPanelData } = config;

  // Check if there is at least 1 field selected
  if (
    queryData.fields.x.length === 0 &&
    queryData.fields.y.length === 0 &&
    queryData.fields.z.length === 0 &&
    queryData.fields.breakdown?.length === 0
  ) {
    return "";
  }

  if (chartType === "boxplot") return buildBoxplotStatsQuery(queryData, dashboardPanelData);

  const stream = queryData.fields.stream;
  const streamAlias = queryData?.joins?.length ? stream : "";

  const yBucket = chartType === "heatmap" ? heatmapYBucketPlan(config, streamAlias) : null;
  if (yBucket === "reject") return "";

  // Merge all field lists
  const allFields = [
    ...queryData.fields.x,
    ...queryData.fields.y,
    ...(queryData.fields?.breakdown || []),
    ...(queryData.fields?.z || []),
  ]
    .flat()
    .filter((fieldObj: any) => !fieldObj.isDerived);

  // Build SELECT clause and track valid fields
  const selectExpressions: string[] = [];
  const validFieldAliases = new Set<string>();

  for (const field of allFields) {
    const expr =
      yBucket && field === yBucket.field
        ? `${yBucket.select} as "${field.alias}"`
        : buildFieldExpression(field, streamAlias);
    if (expr) {
      selectExpressions.push(expr);
      validFieldAliases.add(field.alias);
    }
  }

  if (selectExpressions.length === 0) {
    return "";
  }

  let query = `SELECT ${selectExpressions.join(", ")}`;

  // FROM clause with JOIN support
  query += ` FROM "${stream}" ${buildSQLJoinsFromInput(queryData.joins, streamAlias, queryData.fields.stream_type)}`;

  // WHERE clause
  const whereClause = buildWhereClause(queryData.fields.filter.conditions, dashboardPanelData);
  const extraWhere = yBucket?.where || rawValuePresentSql(queryData, chartType, streamAlias);
  query += extraWhere ? andWhere(whereClause, extraWhere) : whereClause;

  // GROUP BY clause - chart-type-specific logic
  // Only include fields that have valid expressions (are in validFieldAliases)
  const xAxisAliases = queryData.fields.x
    .filter((it: any) => !it?.isDerived && validFieldAliases.has(it?.alias))
    .map((it: any) => it?.alias);

  const yAxisAliases = queryData.fields.y
    .filter((it: any) => !it?.isDerived && validFieldAliases.has(it?.alias))
    .map((it: any) => it?.alias);

  const breakdownAliases =
    queryData.fields?.breakdown
      ?.filter((it: any) => !it?.isDerived && validFieldAliases.has(it?.alias))
      ?.map((it: any) => it?.alias) || [];

  const tableTypeWithXFieldOnly =
    chartType === "table" &&
    xAxisAliases.length > 0 &&
    yAxisAliases.length === 0 &&
    !breakdownAliases?.length;

  if (!tableTypeWithXFieldOnly) {
    if (chartType === "heatmap") {
      if (xAxisAliases.length && yAxisAliases.length) {
        query += ` GROUP BY ${xAxisAliases.join(", ")}, ${yAxisAliases.join(", ")}`;
      }
    } else if (breakdownAliases?.length) {
      if (xAxisAliases.length && breakdownAliases.length) {
        query += ` GROUP BY ${xAxisAliases.join(", ")}, ${breakdownAliases.join(", ")}`;
      }
    } else {
      if (xAxisAliases.length) {
        query += ` GROUP BY ${xAxisAliases.join(", ")}`;
      }
    }
  }

  // HAVING clause - support multiple fields from y-axis and z-axis
  const havingClauses: string[] = [];

  // Process y-axis having conditions (skip for heatmap and raw-value charts, which are not grouped)
  if (chartType !== "heatmap" && !isRawValueChart(chartType)) {
    queryData.fields.y.forEach((field: any) => {
      if (
        field?.havingConditions?.[0]?.operator &&
        field?.havingConditions?.[0]?.value !== undefined &&
        field?.havingConditions?.[0]?.value !== null &&
        field?.havingConditions?.[0]?.value !== ""
      ) {
        havingClauses.push(
          `${field.alias} ${field.havingConditions[0].operator} ${field.havingConditions[0].value}`,
        );
      }
    });
  }

  // Process z-axis having conditions
  const zAxisFields = queryData.fields?.z || [];
  zAxisFields.forEach((field: any) => {
    if (
      field?.havingConditions?.[0]?.operator &&
      field?.havingConditions?.[0]?.value !== undefined &&
      field?.havingConditions?.[0]?.value !== null &&
      field?.havingConditions?.[0]?.value !== ""
    ) {
      havingClauses.push(
        `${field.alias} ${field.havingConditions[0].operator} ${field.havingConditions[0].value}`,
      );
    }
  });

  if (havingClauses.length > 0) {
    query += " HAVING " + havingClauses.join(" AND ");
  }

  // ORDER BY clause
  const orderByArr: string[] = [];
  allFields.forEach((field: any) => {
    if (field?.sortBy) {
      orderByArr.push(`${field?.alias} ${field?.sortBy}`);
    }
  });

  if (orderByArr.length > 0) {
    query += ` ORDER BY ${orderByArr.join(", ")}`;
  }

  // LIMIT clause
  const queryLimit =
    queryData.config.limit || (isRawValueChart(chartType) ? DISTRIBUTION_ROW_LIMIT : 0);
  if (queryLimit > 0) {
    query += ` LIMIT ${queryLimit}`;
  }

  return query;
}

/** Double-quotes a stored identifier; an imported dashboard's alias or stream must not reach the SQL as syntax. */
export const quoteIdentifier = (name: unknown): string => `"${String(name).replace(/"/g, '""')}"`;

/** A box plot's builder query: the y field's five-number summary per x category, over every matching row. */
function buildBoxplotStatsQuery(queryData: any, dashboardPanelData: any): string {
  const stream = queryData.fields.stream;
  const streamAlias = queryData?.joins?.length ? stream : "";
  const valueField = queryData.fields.y.find((field: any) => !field?.isDerived);
  // Percentiles of a text column fail on the server; panel validation explains why nothing ran.
  if (isNonNumericYField(valueField, dashboardPanelData)) return "";
  const value = valueField ? buildSQLQueryFromInput(valueField, streamAlias) : "";
  if (!value) return "";
  const category = queryData.fields.x.find((field: any) => !field?.isDerived);
  const categorySql = category ? buildSQLQueryFromInput(category, streamAlias) : "";
  const categoryAlias = categorySql ? quoteIdentifier(category.alias) : "";
  const categoryExpr = categorySql ? `${categorySql} as ${categoryAlias}` : "";
  const stats = BOXPLOT_STATS.map(
    (stat) =>
      `${stat.sql(value)} as ${quoteIdentifier(boxplotStatAlias(valueField.alias, stat.column))}`,
  );

  let query = `SELECT ${[categoryExpr, ...stats].filter(Boolean).join(", ")}`;
  query += ` FROM ${quoteIdentifier(stream)} ${buildSQLJoinsFromInput(queryData.joins, streamAlias, queryData.fields.stream_type)}`;
  query += buildWhereClause(queryData.fields.filter.conditions, dashboardPanelData);
  if (categoryExpr) {
    query += ` GROUP BY ${categoryAlias}`;
    const direction = String(category.sortBy ?? "").toUpperCase();
    if (["ASC", "DESC"].includes(direction)) query += ` ORDER BY ${categoryAlias} ${direction}`;
  }
  // A high-cardinality category must not return more boxes than a panel can draw.
  const limit =
    queryData.config.limit > 0 ? queryData.config.limit : categoryExpr ? DISTRIBUTION_ROW_LIMIT : 0;
  if (limit) query += ` LIMIT ${limit}`;
  return query;
}

/** The bucketed y SELECT expression and range condition for a heatmap whose y is a numeric column, "reject" when the settings must not run, or null when bucketing is off. */
function heatmapYBucketPlan(
  config: { queryData: any; dashboardPanelData: any },
  streamAlias: string,
): { field: any; select: string; where: string } | "reject" | null {
  const field = config.queryData.fields.y?.[0];
  const panelConfig = config.dashboardPanelData?.data?.config;
  if (!isNumericYField(field, config.dashboardPanelData)) return null;
  if (heatmapYBucketError(panelConfig)) return "reject";
  const bucketing = heatmapYBucketing(panelConfig);
  if (!bucketing) return null;
  const expr = buildSQLQueryFromInput(field, streamAlias);
  if (!expr) return null;
  return {
    field,
    select: heatmapYBucketSql(expr, bucketing.bucket),
    where: heatmapYRangeSql(expr, bucketing.range),
  };
}

/** A raw-value chart keeps only rows with a y value, so its row cap is not spent on rows it cannot plot. */
function rawValuePresentSql(
  queryData: { fields: { y: BuilderYField[] } },
  chartType: string,
  streamAlias: string,
): string {
  if (!isRawValueChart(chartType)) return "";
  const fields = queryData.fields.y.filter((field) => !field?.isDerived);
  // An aggregate cannot go in WHERE, and skipping one y field would drop the rows only it has.
  if (
    fields.some(
      (field) => field?.type === "raw" || !ROW_SCALAR_FUNCTIONS.has(field?.functionName ?? null),
    )
  ) {
    return "";
  }
  const present = fields
    .map((field) => buildSQLQueryFromInput(field, streamAlias))
    .filter(Boolean)
    .map((expr: string) => `${/^[\w."]+$/.test(expr) ? expr : `(${expr})`} IS NOT NULL`);
  return present.length > 1 ? `(${present.join(" OR ")})` : (present[0] ?? "");
}

/** `whereClause` (" WHERE ..." or "") with `condition` ANDed on, keeping the user's OR groups intact. */
function andWhere(whereClause: string, condition: string): string {
  const existing = whereClause.replace(/^ WHERE /, "").trim();
  return existing ? ` WHERE (${existing}) AND ${condition}` : ` WHERE ${condition}`;
}

export function addMissingArgs(fields: any): any {
  const { functionName, args } = fields;

  // Find the function definition in functionValidation
  const functionDef = functionValidation.find(
    (fn: any) => fn.functionName === (functionName ?? null),
  );

  if (!functionDef) {
    return fields;
  }

  const updatedArgs = [...args]; // Clone the existing args array

  // Iterate through the function definition's arguments
  functionDef.args.forEach((argDef: any, index: number) => {
    const isArgProvided = updatedArgs?.[index]?.type
      ? argDef.type.map((t: any) => t.value).includes(updatedArgs[index]?.type)
      : false;

    if (!isArgProvided) {
      // If the argument is missing, add it
      const argType = argDef.type[0].value; // Always take the first type
      const defaultValue =
        argDef.defaultValue !== undefined ? argDef.defaultValue : argType === "field" ? {} : "";

      updatedArgs.push({
        type: argType,
        value: defaultValue,
      });
    }
  });

  return {
    ...fields,
    args: updatedArgs,
  };
}

/**
 * Format a value to be used in a SQL query.
 * @param value - the value to format
 * @returns the formatted value
 */

const formatValue = (
  value: any,
  column: { field: string; streamAlias: string },
  dashboardPanelData: any,
): string | null => {
  // streamAlias can be undefined or null, also, groupedfield will have one entry with streamAlias as null
  // so we need to handle both cases
  const streamFields = column.streamAlias
    ? dashboardPanelData?.meta?.streamFields?.groupedFields.find(
        (it: any) => it.stream_alias === column.streamAlias,
      )
    : dashboardPanelData?.meta?.streamFields?.groupedFields.find(
        (it: any) => it.stream_alias === null || it.stream_alias === undefined,
      );

  const columnType = streamFields?.schema?.find((it: any) => it.name == column.field)?.type;
  if (value == null) {
    // if value is null or undefined, return it as is
    return value;
  }

  // if value is a string, remove any single quotes and add double quotes
  let tempValue = value;
  if (value?.length > 1 && value.startsWith("'") && value.endsWith("'")) {
    tempValue = value.substring(1, value.length - 1);
  }
  // escape any single quotes in the value
  tempValue = escapeSingleQuotes(String(tempValue));
  // Quote string values, leave numeric values unquoted
  if (columnType === "Utf8") {
    tempValue = `'${tempValue}'`;
  } else if (columnType === undefined) {
    // Schema not loaded — infer from value: quote unless it's purely numeric
    const isNumeric = tempValue !== "" && !isNaN(Number(tempValue));
    tempValue = isNumeric ? `${tempValue}` : `'${tempValue}'`;
  }

  return tempValue;
};

/**
 * Format a value for an IN clause in a SQL query.
 * If the value contains a variable, e.g. $variable, it will be returned as is.
 * Otherwise, if the value is a string, it will be split into individual values
 * using the `splitQuotedString` util function. Each value will be escaped and
 * enclosed in single quotes, and the resulting array of strings will be joined
 * with commas.
 * @param value - the value to format
 * @returns the formatted value
 */
const formatINValue = (value: any) => {
  // if variable is present, don't want to use splitQuotedString
  if (value?.includes("$") || value?.includes("{{")) {
    if (value.startsWith("(") && value.endsWith(")")) {
      return value.substring(1, value.length - 1);
    }
    return value;
  } else {
    return splitQuotedString(value ?? "")
      ?.map((it: any) => {
        return `'${escapeSingleQuotes(it)}'`;
      })
      .join(", ");
  }
};

/**
 * Build a single condition from the given condition object.
 * @param {object} condition - a filter object with properties for column,
 *   operator, value, and logicalOperator.
 * @returns {string} - the condition as a string.
 */
export const buildCondition = (condition: any, dashboardPanelData: any) => {
  // Check if joins exist to determine whether to use stream alias
  const hasJoins =
    dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex]?.joins?.length > 0;

  const streamAlias = hasJoins
    ? (condition?.column?.streamAlias ??
      dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields.stream)
    : "";

  if (condition.filterType === "group") {
    const groupQuery = joinConditions(condition.conditions, dashboardPanelData);
    return groupQuery ? `(${groupQuery})` : "";
  } else if (condition.type === "list" && condition.values?.length > 0) {
    const fieldRef = streamAlias
      ? `${streamAlias}.${condition.column.field}`
      : condition.column.field;
    return `${fieldRef} IN (${condition.values
      .map((value: any) => formatValue(value, condition.column, dashboardPanelData))
      .join(", ")})`;
  } else if (condition.type === "condition" && condition.operator != null) {
    let selectFilter = "";
    if (["Is Null", "Is Not Null"].includes(condition.operator)) {
      const fieldRef = streamAlias
        ? `${streamAlias}.${condition.column.field}`
        : condition.column.field;
      selectFilter += `${fieldRef} `;
      switch (condition.operator) {
        case "Is Null":
          selectFilter += `IS NULL`;
          break;
        case "Is Not Null":
          selectFilter += `IS NOT NULL`;
          break;
      }
    } else if (condition.operator === "Is Empty" || condition.operator === "Is Not Empty") {
      const fieldRef = streamAlias
        ? `${streamAlias}.${condition.column.field}`
        : condition.column.field;
      selectFilter +=
        condition.operator === "Is Empty"
          ? `(${fieldRef} IS NULL OR ${fieldRef} = '')`
          : `(${fieldRef} IS NOT NULL AND ${fieldRef} != '')`;
    } else if (condition.operator === "IN") {
      const fieldRef = streamAlias
        ? `${streamAlias}.${condition.column.field}`
        : condition.column.field;
      selectFilter += `${fieldRef} IN (${formatINValue(condition.value)})`;
    } else if (condition.operator === "NOT IN") {
      const fieldRef = streamAlias
        ? `${streamAlias}.${condition.column.field}`
        : condition.column.field;
      selectFilter += `${fieldRef} NOT IN (${formatINValue(condition.value)})`;
    } else if (condition.operator === "match_all") {
      selectFilter += `match_all(${formatValue(condition.value, condition.column, dashboardPanelData)})`;
    } else if (condition.operator === "str_match" || condition.operator === "Contains") {
      const fieldRef = streamAlias
        ? `${streamAlias}.${condition.column.field}`
        : condition.column.field;
      selectFilter += `str_match(${fieldRef}, ${formatValue(
        condition.value,
        condition.column,
        dashboardPanelData,
      )})`;
    } else if (condition.operator === "str_match_ignore_case") {
      const fieldRef = streamAlias
        ? `${streamAlias}.${condition.column.field}`
        : condition.column.field;
      selectFilter += `str_match_ignore_case(${fieldRef}, ${formatValue(condition.value, condition.column, dashboardPanelData)})`;
    } else if (condition.operator === "re_match") {
      const fieldRef = streamAlias
        ? `${streamAlias}.${condition.column.field}`
        : condition.column.field;
      // Not the re_match UDF: it strips escapes such as `\b`, so the pattern would not mean what was typed.
      selectFilter += `regexp_like(${fieldRef}, ${formatValue(
        condition.value,
        condition.column,
        dashboardPanelData,
      )})`;
    } else if (condition.operator === "re_not_match") {
      const fieldRef = streamAlias
        ? `${streamAlias}.${condition.column.field}`
        : condition.column.field;
      selectFilter += `NOT regexp_like(${fieldRef}, ${formatValue(
        condition.value,
        condition.column,
        dashboardPanelData,
      )})`;
    } else if (
      (condition.value != null && condition.value !== "") ||
      // `x <> ''` parsed from SQL is a real filter, unlike a value not entered yet
      (condition.emptyLiteral && condition.value === "" && ["=", "<>"].includes(condition.operator))
    ) {
      const fieldRef = streamAlias
        ? `${streamAlias}.${condition.column.field}`
        : condition.column.field;
      selectFilter += `${fieldRef} `;
      switch (condition.operator) {
        case "=":
        case "<>":
        case "<":
        case ">":
        case "<=":
        case ">=":
          // formatValue leaves "" unquoted on a non-string column
          selectFilter += `${condition.operator} ${
            condition.value === ""
              ? "''"
              : formatValue(condition.value, condition.column, dashboardPanelData)
          }`;
          break;
        case "Not Contains":
          selectFilter += `NOT LIKE '%${escapeSingleQuotes(condition.value)}%'`;
          break;
        case "Starts With":
          selectFilter += `LIKE '${escapeSingleQuotes(condition.value)}%'`;
          break;
        case "Ends With":
          selectFilter += `LIKE '%${escapeSingleQuotes(condition.value)}'`;
          break;
        case "Not Starts With":
          selectFilter += `NOT LIKE '${escapeSingleQuotes(condition.value)}%'`;
          break;
        case "Not Ends With":
          selectFilter += `NOT LIKE '%${escapeSingleQuotes(condition.value)}'`;
          break;
        default:
          selectFilter += `${condition.operator} ${formatValue(
            condition.value,
            condition.column,
            dashboardPanelData,
          )}`;
          break;
      }
    }
    return selectFilter;
  }
  return "";
};

// A blank condition is dropped with its connector, so each kept item keeps its own AND/OR.
const buildConditionList = (
  conditions: any[],
  dashboardPanelData: any,
): { sql: string; logicalOperator: string }[] =>
  conditions
    .map((condition: any) => ({
      sql: buildCondition(condition, dashboardPanelData),
      logicalOperator: condition?.logicalOperator || "AND",
    }))
    .filter(({ sql }) => Boolean(sql));

/**
 * Build a WHERE clause from the given filter data.
 * @param {array} filterData - an array of filter objects, each with properties
 *   for column, operator, value, and logicalOperator.
 * @returns {string} - the WHERE clause as a string.
 */
const buildWhereClause = (filterData: any, dashboardPanelData: any) => {
  const whereQuery = joinConditions(filterData, dashboardPanelData);
  return whereQuery ? ` WHERE ${whereQuery}` : "";
};

/**
 * Join conditions with their logical operators. A condition's logicalOperator
 * joins it to the condition before it, so each condition is paired with its own
 * operator before empty ones are dropped; dropping first shifts the operators
 * and can leave a trailing AND.
 */
const joinConditions = (conditions: any[], dashboardPanelData: any): string =>
  buildConditionList(conditions ?? [], dashboardPanelData)
    .map((part, index) => (index === 0 ? part.sql : `${part.logicalOperator} ${part.sql}`))
    .join(" ");

export const mapChart = (dashboardPanelData: any) => {
  const queryData = dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex];
  const { name, value_for_maps } = queryData.fields;

  return buildChartQuery({
    selectFields: [
      { name: "name", field: name },
      { name: "value_for_maps", field: value_for_maps },
    ],
    groupByFields: [name],
    havingField: value_for_maps,
    queryData,
    dashboardPanelData,
  });
};

export const geoMapChart = (dashboardPanelData: any) => {
  const queryData = dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex];
  const { latitude, longitude, weight } = queryData.fields;

  return buildChartQuery({
    selectFields: [
      { name: "latitude", field: latitude },
      { name: "longitude", field: longitude },
      { name: "weight", field: weight },
    ],
    groupByFields: [latitude, longitude],
    havingField: weight,
    queryData,
    dashboardPanelData,
  });
};

export const sankeyChartQuery = (dashboardPanelData: any) => {
  const queryData = dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex];
  const { source, target, value } = queryData.fields;

  return buildChartQuery({
    selectFields: [
      { name: "source", field: source },
      { name: "target", field: target },
      { name: "value", field: value },
    ],
    groupByFields: [source, target],
    havingField: value,
    queryData,
    dashboardPanelData,
  });
};
