import { splitQuotedString } from "@/utils/zincutils";
import { escapeSqlLiteral, sqlLiteralTerms } from "@/utils/queryUtils";
import { maxParenDepth, SQL_PARSE_MAX_DEPTH } from "@/utils/query/sqlComplexity";

const EXPLAIN_HEAD = /^EXPLAIN\s+(?:ANALYZE|VERBOSE|FORMAT|SELECT|WITH)\b/i;

// A linear scan, not a regex: a repeated comment group backtracks exponentially on hostile input.
const skipLeadingTrivia = (query: string): number => {
  let i = 0;
  while (i < query.length) {
    if (/\s/.test(query[i])) {
      i += 1;
    } else if (query.startsWith("--", i)) {
      const eol = query.indexOf("\n", i);
      i = eol === -1 ? query.length : eol + 1;
    } else if (query.startsWith("/*", i)) {
      const close = query.indexOf("*/", i + 2);
      if (close === -1) return query.length;
      i = close + 2;
    } else {
      break;
    }
  }
  return i;
};

export const isExplainQuery = (query: string): boolean =>
  typeof query === "string" && EXPLAIN_HEAD.test(query.slice(skipLeadingTrivia(query)));

let parser: any;
let parserImportPromise: Promise<any> | null = null;

/**
 * Returns true when the query is a full SQL statement, false when it is a plain
 * filter/WHERE-clause expression used in non-SQL mode.
 *
 * Full SQL always starts with SELECT, WITH (CTE) or EXPLAIN <plan keyword>; filter
 * expressions start with a field name, function call, or operator — never with those.
 *
 * Examples that return true  (SQL mode):
 *   SELECT * FROM "stream"
 *   SELECT histogram(_timestamp) … FROM "stream" GROUP BY …
 *   WITH cte AS (SELECT …) SELECT * FROM cte
 *
 * Examples that return false (filter / non-SQL mode):
 *   level = 'error'
 *   level = 'error' AND status = 500
 *   str_match(log, 'error')
 *   source_from = 'web'          ← "from" inside a field name, not SQL
 *   match_all('SELECT * FROM x') ← SQL inside a string value, not a SQL query
 */
export const isSqlQuery = (query: string): boolean => {
  if (!query || typeof query !== "string") return false;
  // Anchored at start so field names like "select_count" or "with_clause"
  // are not mistaken for SQL keywords.
  return /^\s*(SELECT|WITH)\s+/i.test(query) || isExplainQuery(query);
};

/**
 * Helper function to check if the query is a simple "SELECT * FROM....." query
 * @param query The SQL query string to check
 * @returns true if the query is a SELECT * query, false otherwise
 */
export const isSimpleSelectAllQuery = (query: string): boolean => {
  if (!query || typeof query !== "string") return false;

  // Normalize the query by removing extra whitespace
  const normalizedQuery = query.trim().replace(/\s+/g, " ");

  // Pattern to match: SELECT * FROM followed by anything (case insensitive)
  const selectAllPattern = /^select\s+\*\s+from\s+/i;

  return selectAllPattern.test(normalizedQuery);
};

const importSqlParser = async () => {
  if (!parserImportPromise) {
    parserImportPromise = (async () => {
      const useSqlParser: any = await import("@/composables/useParser");
      const { sqlParser }: any = useSqlParser.default();
      parser = await sqlParser();
      return parser;
    })();
    parserImportPromise.catch(() => {
      parserImportPromise = null;
    });
  }
  return parserImportPromise;
};

const LABEL_BASE_QUERY = "select * from 'default'";

/** A node-sql-parser AST node; only the keys this file reads or sets are named. */
interface SqlAstNode {
  where?: SqlAstNode | null;
  parentheses?: boolean;
  [key: string]: unknown;
}

// Sets `where` on the query, ANDed after a WHERE it already has.
const withWhereClause = (originalQuery: string, where: SqlAstNode) => {
  const astOfOriginalQuery: SqlAstNode = parser.astify(originalQuery);
  const newAst = {
    ...astOfOriginalQuery,
    where: astOfOriginalQuery.where
      ? {
          type: "binary_expr",
          operator: "AND",
          left: {
            ...astOfOriginalQuery.where,
            parentheses: true,
          },
          right: {
            ...where,
            parentheses: true,
          },
        }
      : where,
  };
  const sql = parser.sqlify(newAst);
  return sql.replace(/`/g, '"');
};

export const addLabelsToSQlQuery = async (originalQuery: any, labels: any) => {
  await importSqlParser();

  let dummyQuery = LABEL_BASE_QUERY;

  for (let i = 0; i < labels.length; i++) {
    const label = labels[i];
    dummyQuery = await addLabelToSQlQuery(dummyQuery, label.name, label.value, label.operator);
  }

  try {
    return withWhereClause(originalQuery, parser.astify(dummyQuery).where);
  } catch (error: any) {
    console.error("There was an error generating query:", error);
  }
};

/** A filter row as `addLabelsToSQlQuery` takes it; `logicalOperator` joins it to the item before it. */
export interface SqlLabel {
  name?: string;
  operator?: string;
  value?: string | string[];
  logicalOperator?: string;
}

export interface SqlLabelGroup {
  logicalOperator?: string;
  conditions: (SqlLabel | SqlLabelGroup)[];
}

const isLabelGroup = (item: SqlLabel | SqlLabelGroup): item is SqlLabelGroup =>
  Array.isArray((item as SqlLabelGroup).conditions);

// Joined left to right without parentheses, like the panel builder's joinConditions text, so AND binds tighter than OR.
const labelGroupWhere = async (group: SqlLabelGroup): Promise<SqlAstNode | null> => {
  let where: SqlAstNode | null = null;
  for (const item of group.conditions) {
    const node: SqlAstNode | null = isLabelGroup(item)
      ? await labelGroupWhere(item)
      : parser.astify(
          await addLabelToSQlQuery(LABEL_BASE_QUERY, item.name, item.value, item.operator),
        ).where;
    if (!node) continue;
    if (isLabelGroup(item)) node.parentheses = true;
    const operator = item.logicalOperator === "OR" ? "OR" : "AND";
    where = where ? { type: "binary_expr", operator, left: where, right: node } : node;
  }
  return where;
};

/** As `addLabelsToSQlQuery`, for an AND/OR tree; each row renders exactly as it does there. */
export const addLabelGroupToSQlQuery = async (originalQuery: string, group: SqlLabelGroup) => {
  await importSqlParser();
  try {
    const where = await labelGroupWhere(group);
    return where ? withWhereClause(originalQuery, where) : originalQuery;
  } catch (error) {
    console.error("There was an error generating query:", error);
  }
};

const formatValue = (value: any): string | null => {
  if (value == null) {
    // if value is null or undefined, return it as is
    return value;
  }

  // if value is a string, remove any single quotes and add double quotes
  let tempValue = value;
  if (value?.length > 1 && value.startsWith("'") && value.endsWith("'")) {
    tempValue = value.substring(1, value.length - 1);
  }
  tempValue = escapeSqlLiteral(String(tempValue));
  // add double quotes around the value
  tempValue = `'${tempValue}'`;
  return tempValue;
};

const chr92Node = (): SqlAstNode => ({
  type: "function",
  name: { name: [{ type: "default", value: "chr" }] },
  args: { type: "expr_list", value: [{ type: "number", value: 92 }] },
});

// The parser rejects `LIKE 'a' || 'b'`, so a pattern written in pieces goes in parentheses, as sqlStringExpr writes it.
const likePatternNode = (pattern: string): SqlAstNode => {
  const terms = sqlLiteralTerms(pattern);
  if (terms.length < 2) return { type: "string", value: escapeSqlLiteral(pattern) };
  const nodes = terms.map((term) =>
    term === "chr(92)" ? chr92Node() : { type: "string", value: term.slice(1, -1) },
  );
  return {
    ...nodes.reduce((left, right) => ({ type: "binary_expr", operator: "||", left, right })),
    parentheses: true,
  };
};

export const addLabelToSQlQuery = async (
  originalQuery: any,
  label: any,
  value: any,
  operator: any,
) => {
  await importSqlParser();

  let condition: any;

  if (operator === "match_all") {
    condition = `match_all(${formatValue(value)})`;
  } else if (operator === "str_match" || operator === "Contains") {
    condition = `str_match(${label}, ${formatValue(value)})`;
  } else if (operator === "str_match_ignore_case") {
    condition = `str_match_ignore_case(${label}, ${formatValue(value)})`;
  } else if (operator === "re_match") {
    condition = `re_match(${label}, ${formatValue(value)})`;
  } else if (operator === "re_not_match") {
    condition = `re_not_match(${label}, ${formatValue(value)})`;
  } else {
    let pattern: SqlAstNode | undefined;
    switch (operator) {
      // case "Contains":
      //   operator = "LIKE";
      //   value = "%" + escapeSingleQuotes(value) + "%";
      //   break;
      case "Not Contains":
        operator = "NOT LIKE";
        pattern = likePatternNode(`%${value}%`);
        break;
      case "Starts With":
        operator = "LIKE";
        pattern = likePatternNode(`${value}%`);
        break;
      case "Ends With":
        operator = "LIKE";
        pattern = likePatternNode(`%${value}`);
        break;
      case "Is Null":
        operator = "IS NULL";
        break;
      case "Is Not Null":
        operator = "IS NOT NULL";
        break;
      case "IN":
        operator = "IN";
        // add brackets if not present in "IN" conditions
        value = (Array.isArray(value) ? value : splitQuotedString(value)).map((it: string) => ({
          type: "single_quote_string",
          value: it == null ? it : escapeSqlLiteral(String(it)),
        }));
        break;
      case "NOT IN":
        operator = "NOT IN";
        // add brackets if not present in "NOT IN" conditions
        value = (Array.isArray(value) ? value : splitQuotedString(value)).map((it: string) => ({
          type: "single_quote_string",
          value: it == null ? it : escapeSqlLiteral(String(it)),
        }));
        break;
      case "=":
      case "<>":
      case "!=":
      case "<":
      case ">":
      case "<=":
      case ">=":
        // If value starts and ends with quote, remove it
        value =
          value && value.length > 1 && value.startsWith("'") && value.endsWith("'")
            ? value.substring(1, value.length - 1)
            : value;
        value = value == null ? value : escapeSqlLiteral(String(value));
        break;
    }

    // Construct condition based on operator
    condition =
      operator === "IS NULL" || operator === "IS NOT NULL"
        ? {
            type: "binary_expr",
            operator: operator,
            left: {
              type: "column_ref",
              table: null,
              column: label,
            },
            right: {
              type: "",
            },
          }
        : {
            type: "binary_expr",
            operator: operator,
            left: {
              type: "column_ref",
              table: null,
              column: label,
            },
            right: pattern ?? {
              type: operator === "IN" || operator === "NOT IN" ? "expr_list" : "string",
              value: value,
            },
          };
  }

  const ast: any = parser.astify(originalQuery);

  let query = "";
  if (!ast.where) {
    // If there is no WHERE clause, create a new one
    const newWhereClause = condition;

    const newAst = {
      ...ast,
      where: newWhereClause,
    };

    const sql = parser.sqlify(newAst);
    const quotedSql = sql.replace(/`/g, '"');
    query = quotedSql;
  } else {
    const newCondition = {
      type: "binary_expr",
      operator: "AND",
      // parentheses: true,
      left: {
        // parentheses: true,
        ...ast.where,
      },
      right: condition,
    };

    const newAst = {
      ...ast,
      where: newCondition,
    };

    const sql = parser.sqlify(newAst);
    const quotedSql = sql.replace(/`/g, '"');

    query = quotedSql;
  }

  return query;
};

export const getStreamFromQuery = async (query: any) => {
  await importSqlParser();

  try {
    const ast: any = parser.astify(query);
    return ast?.from[0]?.table || "";
  } catch (e: any) {
    return "";
  }
};

// returns 'ASC' or 'DESC' if exist
// return null if not exist

export const isGivenFieldInOrderBy = async (sqlQuery: string, fieldAlias: string) => {
  try {
    await importSqlParser();
    const ast: any = parser.astify(sqlQuery);

    if (ast?.orderby) {
      for (const item of ast.orderby) {
        if (item?.expr?.column?.expr?.value === fieldAlias) {
          return item.type; // 'ASC' or 'DESC'
        }
      }
    }

    return null;
  } catch (error) {
    // Handle the error as needed
    return null;
  }
};

/**
 * Reconstruct a CASE expression from AST node to SQL string
 * @param caseExpr The CASE expression AST node
 * @param parser The SQL parser instance (must be initialized)
 * @returns SQL string representation of the CASE expression
 */
function reconstructCaseExpression(caseExpr: any, sqlParser: any): string {
  try {
    // Use the parser to sqlify just the case expression
    // We wrap it in a minimal SELECT to get the expression
    const tempAst = {
      type: "select",
      columns: [{ expr: caseExpr, as: null }],
      from: [{ table: "temp", as: null }],
    };
    const sql = sqlParser.sqlify(tempAst);
    // Extract just the CASE expression from "SELECT CASE ... FROM temp"
    // Use [\s\S] instead of . with s flag for cross-line matching
    const match = sql.match(/SELECT\s+(CASE[\s\S]+?END)\s+FROM/i);
    if (match && match[1]) {
      return match[1].replace(/`/g, '"');
    }
    // Fallback: return the whole expression part
    const selectMatch = sql.match(/SELECT\s+([\s\S]+?)\s+FROM/i);
    if (selectMatch && selectMatch[1]) {
      return selectMatch[1].replace(/`/g, '"');
    }
    return "";
  } catch (e) {
    return "";
  }
}

interface GroupByKey {
  type?: string;
  value?: unknown;
  column?: string | { expr?: { value?: unknown } };
}

interface SelectedField {
  column: string;
  alias: string;
  aggregationFunction: string | null;
}

const TIME_BUCKET_FUNCTIONS = new Set([
  "histogram",
  "date_bin",
  "date_bin_gapfill",
  "date_trunc",
  "time_bucket",
]);

/** Whether a SELECT column is the timestamp or a time bucket of it, which groups by time rather than by an entity. */
export const isTimeField = (field: SelectedField, timestampColumn: string): boolean =>
  field.aggregationFunction === null
    ? field.column === timestampColumn
    : TIME_BUCKET_FUNCTIONS.has(field.aggregationFunction);

/** The SELECT names of a parsed query's GROUP BY keys, in GROUP BY order; keys no SELECT column carries are dropped. */
export function extractGroupByAliases(
  parsedAst: { groupby?: GroupByKey[] | { columns?: GroupByKey[] | null } | null } | null,
  fields: SelectedField[],
): string[] {
  const groupBy = parsedAst?.groupby;
  const keys = (Array.isArray(groupBy) ? groupBy : groupBy?.columns) ?? [];
  const aliases: string[] = [];
  keys.forEach((key) => {
    let field: SelectedField | undefined;
    if (key?.type === "number" && typeof key.value === "number") {
      field = fields[key.value - 1];
    } else if (key?.type === "column_ref") {
      const name = typeof key.column === "string" ? key.column : key.column?.expr?.value;
      field =
        fields.find((it) => it.alias === name) ??
        fields.find((it) => it.column === name && it.aggregationFunction === null);
    }
    if (field?.alias && !aliases.includes(field.alias)) aliases.push(field.alias);
  });
  return aliases;
}

// Function to extract field names, aliases, aggregation functions, and stream aliases
export function extractFields(parsedAst: any, timeField: string, sqlParser?: any) {
  let fields = parsedAst.columns.map((column: any) => {
    const field: any = {
      column: "",
      alias: "",
      aggregationFunction: null,
      streamAlias: null, // For JOIN queries - which stream/table the field belongs to
    };

    if (column.expr.type === "column_ref") {
      field.column = column?.expr?.column?.expr?.value ?? timeField;
      // Extract table/streamAlias for JOIN queries (e.g., "stream_0.field_name")
      field.streamAlias = column?.expr?.table || null;
    } else if (column.expr.type === "aggr_func") {
      field.column = column?.expr?.args?.expr?.column?.expr?.value ?? timeField;
      field.aggregationFunction = aggregationName(column.expr);
      // Extract table/streamAlias from aggregation function argument
      field.streamAlias = column?.expr?.args?.expr?.table || null;
    } else if (column.expr.type === "function") {
      // histogram field
      field.column = column?.expr?.args?.value[0]?.column?.expr?.value ?? timeField;
      field.aggregationFunction = column?.expr?.name?.name[0]?.value?.toLowerCase() ?? "histogram";
      // Extract table/streamAlias from function argument
      field.streamAlias = column?.expr?.args?.value?.[0]?.table || null;
    } else if (column.expr.type === "case" && sqlParser) {
      // CASE/WHEN expression - treat as raw field
      const rawQuery = reconstructCaseExpression(column.expr, sqlParser);
      field.type = "raw";
      field.rawQuery = rawQuery;
      field.column = ""; // No column for raw expressions
      field.aggregationFunction = null;
    }

    field.alias = column?.as ?? field?.column ?? timeField;

    return field;
  });

  // Check if all fields are selected and remove the `*` entry
  const allFieldsSelected = parsedAst.columns.some(
    (column: any) => column.expr && column.expr.column === "*",
  );

  if (allFieldsSelected) {
    // empty fields array
    fields = [];
  }

  return fields;
}

const HAVING_OPERATORS: Record<string, string> = {
  "=": "=",
  "<>": "<>",
  "!=": "<>",
  ">=": ">=",
  "<=": "<=",
  ">": ">",
  "<": "<",
};

interface AstExpr {
  type?: string;
  value?: unknown;
  table?: string | null;
  column?: string | { expr?: { value?: string } };
  name?: string | { name?: { value?: string }[] };
  operator?: string;
  left?: AstExpr;
  right?: AstExpr;
  args?: { distinct?: string | null; expr?: AstExpr; value?: AstExpr[] };
}

interface AstColumn {
  expr: AstExpr;
  as?: string | null;
}

interface AstSelect {
  columns?: AstColumn[];
  having?: AstExpr | null;
  orderby?: { expr: AstExpr; type?: string; nulls?: string | null }[] | null;
  limit?: { seperator?: string; value?: AstExpr[] } | null;
}

interface ClauseField {
  column?: string;
  type?: string;
  havingConditions?: { operator: string; value: number }[];
  sortBy?: "ASC" | "DESC";
}

function nestedColumnName(expr?: AstExpr): string | undefined {
  return typeof expr?.column === "object" ? expr.column?.expr?.value : undefined;
}

function columnRefName(expr: AstExpr): string | undefined {
  return nestedColumnName(expr) ?? (typeof expr.column === "string" ? expr.column : undefined);
}

function aggregationName(expr: AstExpr): string {
  const name = typeof expr.name === "string" ? expr.name.toLowerCase() : "count";
  return expr.args?.distinct ? `${name}-distinct` : name;
}

function exprSignature(expr: AstExpr | undefined, timeField: string): string | null {
  if (expr?.type === "column_ref") {
    return `${expr.table ?? ""}.${columnRefName(expr)}`;
  }
  // The argument's table keeps max(a.took) and max(b.took) apart in a JOIN.
  if (expr?.type === "aggr_func") {
    const arg = expr.args?.expr;
    return `${aggregationName(expr)}(${arg?.table ?? ""}.${nestedColumnName(arg) ?? timeField})`;
  }
  if (expr?.type === "function") {
    const name =
      typeof expr.name === "object" ? expr.name?.name?.[0]?.value?.toLowerCase() : undefined;
    const arg = expr.args?.value?.[0];
    return `${name}(${arg?.table ?? ""}.${nestedColumnName(arg) ?? timeField})`;
  }
  return null;
}

/** Index into ast.columns that a HAVING/ORDER BY expression refers to: by position (ORDER BY only), alias or same expression. */
function resolveSelectIndex(
  expr: AstExpr | undefined,
  columns: AstColumn[],
  timeField: string,
  allowPosition: boolean,
): number {
  if (allowPosition && expr?.type === "number") return Number(expr.value) - 1;
  if (expr?.type === "column_ref" && !expr.table) {
    const name = columnRefName(expr);
    const aliased = name === undefined ? -1 : columns.findIndex((column) => column.as === name);
    if (aliased !== -1) return aliased;
  }
  const signature = exprSignature(expr, timeField);
  if (!signature) return -1;
  return columns.findIndex((column) => exprSignature(column.expr, timeField) === signature);
}

function flattenAnd(expr: AstExpr): AstExpr[] {
  if (
    expr.type === "binary_expr" &&
    expr.operator?.toUpperCase() === "AND" &&
    expr.left &&
    expr.right
  ) {
    return [...flattenAnd(expr.left), ...flattenAnd(expr.right)];
  }
  return [expr];
}

/** Copies HAVING, ORDER BY and LIMIT onto the select-aligned fields (orderedFields in ORDER BY key order), or names the clause the builder cannot express. */
export function applyQueryClauses(
  ast: AstSelect,
  fields: ClauseField[],
  timeField: string,
): { limit: number; orderedFields: ClauseField[]; unsupported?: string } {
  const columns = ast.columns ?? [];
  const fieldFor = (expr: AstExpr | undefined, allowPosition: boolean) => {
    const field = fields[resolveSelectIndex(expr, columns, timeField, allowPosition)];
    return field && (field.column || field.type === "raw") ? field : null;
  };
  const result = { limit: 0, orderedFields: [] as ClauseField[] };

  for (const condition of ast.having ? flattenAnd(ast.having) : []) {
    const operator = condition.operator ? HAVING_OPERATORS[condition.operator] : undefined;
    const field = operator ? fieldFor(condition.left, false) : null;
    const value = condition.right?.type === "number" ? Number(condition.right.value) : NaN;
    if (!operator || !field || !Number.isFinite(value) || field.havingConditions?.length) {
      return { ...result, unsupported: "Contains a HAVING condition the builder cannot express" };
    }
    field.havingConditions = [{ operator, value }];
  }

  for (const key of ast.orderby ?? []) {
    if (key.nulls) return { ...result, unsupported: "Contains ORDER BY with NULLS placement" };
    const field = fieldFor(key.expr, true);
    if (!field)
      return { ...result, unsupported: "Contains ORDER BY on an expression not in SELECT" };
    if (result.orderedFields.includes(field)) {
      return { ...result, unsupported: "Contains ORDER BY on the same field twice" };
    }
    field.sortBy = key.type?.toUpperCase() === "DESC" ? "DESC" : "ASC";
    result.orderedFields.push(field);
  }

  const limitValues = ast.limit?.value ?? [];
  // The parser reports a lone OFFSET as one value, which would otherwise read as a LIMIT.
  const hasOffset = ast.limit?.seperator === "offset" || limitValues.length > 1;
  const limit = limitValues[0]?.type === "number" ? Number(limitValues[0].value) : NaN;
  if (hasOffset || (limitValues.length === 1 && !(limit > 0))) {
    return { ...result, unsupported: "Contains OFFSET or a LIMIT the builder cannot express" };
  }
  if (limitValues.length === 1) result.limit = limit;

  return result;
}

/**
 * Extract JOIN information from parsed AST
 * Returns array of join objects matching the dashboard panel format
 */
export function extractJoins(parsedAst: any): any[] {
  const joins: any[] = [];

  if (!parsedAst?.from || !Array.isArray(parsedAst.from)) {
    return joins;
  }

  // The first item in 'from' is the main table, subsequent items with 'join' property are JOINs
  for (let i = 1; i < parsedAst.from.length; i++) {
    const fromItem = parsedAst.from[i];

    if (fromItem.join) {
      // Parse join type from "INNER JOIN", "LEFT JOIN", etc.
      const joinTypeMatch = fromItem.join.match(/^(INNER|LEFT|RIGHT|FULL|CROSS)/i);
      const joinType = joinTypeMatch ? joinTypeMatch[1].toLowerCase() : "inner";

      // Extract join conditions from ON clause
      const conditions: any[] = [];
      if (fromItem.on) {
        extractJoinConditions(fromItem.on, conditions);
      }

      const joinObj = {
        stream: fromItem.table,
        streamAlias: fromItem.as || `stream_${i - 1}`,
        joinType: joinType,
        conditions: conditions,
      };
      joins.push(joinObj);
    }
  }

  return joins;
}

/**
 * Helper to recursively extract join conditions from ON clause
 */
function extractJoinConditions(onClause: any, conditions: any[]): void {
  if (!onClause) return;

  if (onClause.type === "binary_expr") {
    if (onClause.operator === "AND" || onClause.operator === "OR") {
      // Recurse into left and right
      extractJoinConditions(onClause.left, conditions);
      extractJoinConditions(onClause.right, conditions);
    } else if (["=", "!=", "<>", ">", "<", ">=", "<="].includes(onClause.operator)) {
      // Comparison condition like "a.field = b.field" or "a.field >= b.field"
      const leftField = {
        streamAlias: onClause.left?.table || null,
        field: onClause.left?.column?.expr?.value || onClause.left?.column || "",
      };
      const rightField = {
        streamAlias: onClause.right?.table || null,
        field: onClause.right?.column?.expr?.value || onClause.right?.column || "",
      };

      // Normalize "<>" to "!=" for consistency
      const operation = onClause.operator === "<>" ? "!=" : onClause.operator;

      conditions.push({
        leftField,
        rightField,
        operation,
      });
    }
  }
}

// The builder treats an empty value as "no value yet" and skips the condition.
// `x != ''` in SQL is a real filter, so mark it to keep it.
const emptyLiteralFlag = (condition: any) =>
  ["=", "!=", "<>"].includes(condition?.operator) &&
  ["single_quote_string", "string"].includes(condition?.right?.type) &&
  condition?.right?.value === ""
    ? { emptyLiteral: true }
    : {};

function parseCondition(condition: any) {
  try {
    if (condition.type === "binary_expr") {
      if (condition.operator == "OR" || condition.operator == "AND") {
        const left: any = parseCondition(condition.left);
        const right: any = parseCondition(condition.right);

        // set current logical operator to the right side
        if (Array.isArray(right)) {
          right[0].logicalOperator = condition.operator ?? "AND";
        } else {
          right.logicalOperator = condition.operator ?? "AND";
        }

        // conditions array
        const conditions = [];

        // if left is array
        if (Array.isArray(left)) {
          // distructure left array and push
          conditions.push(...left);
        } else {
          // if left is not array, push left object
          conditions.push(left);
        }

        // if right is array
        if (Array.isArray(right)) {
          // distructure right array and push
          conditions.push(...right);
        } else {
          // if right is not array, push right object
          conditions.push(right);
        }

        // if parentheses are true, create new group
        // else return conditions array
        if (condition.parentheses == true) {
          return {
            filterType: "group",
            logicalOperator: "AND",
            conditions: conditions,
          };
        } else {
          return conditions;
        }
      } else if (
        condition.operator == "=" ||
        condition.operator == "<" ||
        condition.operator == ">" ||
        condition.operator == "<=" ||
        condition.operator == ">="
      ) {
        // Extract column with streamAlias for JOIN support
        const columnObj = {
          field: condition?.left?.column?.expr?.value,
          streamAlias: condition?.left?.table || null,
        };
        return {
          type: "condition",
          values: [],
          column: columnObj,
          operator: condition?.operator,
          value: `${condition?.right?.value}`,
          ...emptyLiteralFlag(condition),
          logicalOperator: "AND",
          filterType: "condition",
        };
      } else if (condition.operator == "!=" || condition.operator == "<>") {
        const columnObj = {
          field: condition?.left?.column?.expr?.value,
          streamAlias: condition?.left?.table || null,
        };
        return {
          type: "condition",
          values: [],
          column: columnObj,
          operator: "<>",
          value: `${condition?.right?.value}`,
          ...emptyLiteralFlag(condition),
          logicalOperator: "AND",
          filterType: "condition",
        };
      } else if (condition.operator == "NOT IN") {
        // create values array based on right side of condition
        // quote the values
        const values = condition?.right?.value?.map((value: any) => `'${value?.value}'`) ?? [];
        const columnObj = {
          field: condition?.left?.column?.expr?.value ?? "",
          streamAlias: condition?.left?.table || null,
        };

        return {
          type: "condition",
          values: [],
          column: columnObj,
          operator: condition?.operator,
          value: values?.join(","),
          logicalOperator: "AND",
          filterType: "condition",
        };
      } else if (condition.operator == "IN") {
        // create values array based on right side of condition
        const values = condition.right.value.map((value: any) => `${value?.value}`);
        const columnObj = {
          field: condition?.left?.column?.expr?.value ?? "",
          streamAlias: condition?.left?.table || null,
        };

        return {
          type: "list",
          values: values,
          column: columnObj,
          operator: null,
          value: null,
          logicalOperator: "AND",
          filterType: "condition",
        };
      } else if (condition.operator == "IS") {
        // consider this as "IS NULL"
        const columnObj = {
          field: condition?.left?.column?.expr?.value,
          streamAlias: condition?.left?.table || null,
        };
        return {
          type: "condition",
          values: [],
          column: columnObj,
          operator: "Is Null",
          value: null,
          logicalOperator: "AND",
          filterType: "condition",
        };
      } else if (condition.operator == "IS NOT") {
        // consider this as "IS NOT NULL"
        const columnObj = {
          field: condition?.left?.column?.expr?.value,
          streamAlias: condition?.left?.table || null,
        };
        return {
          type: "condition",
          values: [],
          column: columnObj,
          operator: "Is Not Null",
          value: null,
          logicalOperator: "AND",
          filterType: "condition",
        };
      } else if (condition?.operator == "LIKE") {
        // Check the pattern to determine the specific operator
        const rightValue = condition?.right?.value || "";
        const columnObj = {
          field: condition?.left?.column?.expr?.value,
          streamAlias: condition?.left?.table || null,
        };

        if (rightValue.startsWith("%") && rightValue.endsWith("%")) {
          // Pattern: %value% - Contains
          const value = rightValue?.replace(/^%/, "").replace(/%$/, "");
          return {
            type: "condition",
            values: [],
            column: columnObj,
            operator: "Contains",
            value: `${value}`,
            logicalOperator: "AND",
            filterType: "condition",
          };
        } else if (rightValue.startsWith("%")) {
          // Pattern: %value - Ends With
          const value = rightValue.replace(/^%/, "");
          return {
            type: "condition",
            values: [],
            column: columnObj,
            operator: "Ends With",
            value: `${value}`,
            logicalOperator: "AND",
            filterType: "condition",
          };
        } else if (rightValue.endsWith("%")) {
          // Pattern: value% - Starts With
          const value = rightValue.replace(/%$/, "");
          return {
            type: "condition",
            values: [],
            column: columnObj,
            operator: "Starts With",
            value: `${value}`,
            logicalOperator: "AND",
            filterType: "condition",
          };
        } else {
          // No % pattern - treat as Contains for fallback
          return {
            type: "condition",
            values: [],
            column: columnObj,
            operator: "Contains",
            value: `${rightValue}`,
            logicalOperator: "AND",
            filterType: "condition",
          };
        }
      } else if (condition?.operator == "NOT LIKE") {
        // right value may have % at the beginning or end or both
        // so we need to remove it
        const value = condition?.right?.value?.replace(/^%/, "").replace(/%$/, "");
        const columnObj = {
          field: condition?.left?.column?.expr?.value,
          streamAlias: condition?.left?.table || null,
        };
        return {
          type: "condition",
          values: [],
          column: columnObj,
          operator: "Not Contains",
          value: `${value}`,
          logicalOperator: "AND",
          filterType: "condition",
        };
      }
    } else if (condition.type === "function") {
      const conditionName = condition?.name?.name?.[0]?.value?.toLowerCase();

      // function with field name and value
      const conditionsWithFieldName = [
        "str_match",
        "str_match_ignore_case",
        "re_match",
        "re_not_match",
      ];

      // function without field name and with value
      const conditionsWithoutFieldName = ["match_all"];

      if (conditionsWithFieldName.includes(conditionName)) {
        const columnObj = {
          field: condition?.args?.value[0]?.column?.expr?.value ?? "",
          streamAlias: condition?.args?.value[0]?.table || null,
        };
        return {
          type: "condition",
          values: [],
          column: columnObj,
          operator: conditionName,
          value: condition?.args?.value[1]?.value ?? "",
          logicalOperator: "AND",
          filterType: "condition",
        };
      } else if (conditionsWithoutFieldName.includes(conditionName)) {
        return {
          type: "condition",
          values: [],
          column: "",
          operator: conditionName,
          value: condition?.args?.value[0]?.value ?? "",
          logicalOperator: "AND",
          filterType: "condition",
        };
      }
    }
    return undefined;
  } catch (error) {
    return {
      filterType: "group",
      logicalOperator: "AND",
      conditions: [],
    };
  }
}

function countWhereLeaves(node: any): number {
  if (!node) return 0;
  if (node.type === "binary_expr" && (node.operator === "AND" || node.operator === "OR")) {
    return countWhereLeaves(node.left) + countWhereLeaves(node.right);
  }
  return 1;
}

const COMPARISON_OPERATORS = ["=", "!=", "<>", "<", ">", "<=", ">="];
const STRING_TYPES = ["string", "single_quote_string"];
const FIELD_FUNCTIONS = ["str_match", "str_match_ignore_case", "re_match", "re_not_match"];

const isColumnRef = (node: any) => node?.type === "column_ref" && !!node.column;
const isStringLiteral = (node: any) => STRING_TYPES.includes(node?.type);
const isValueLiteral = (node: any) => isStringLiteral(node) || node?.type === "number";

// LIKE only round-trips as starts-with, ends-with or a wildcard-free contains.
function isChartableLike(pattern: any): boolean {
  if (typeof pattern !== "string") return false;
  const [lead, trail] = [pattern.startsWith("%"), pattern.endsWith("%")];
  const inner = pattern.replace(/^%/, "").replace(/%$/, "");
  if (!inner || inner.includes("%")) return false;
  return lead && trail ? !inner.includes("_") : lead !== trail;
}

// Whether buildCondition re-emits the leaf with the same meaning (parseCondition drops the rest).
function isChartableLeaf(node: any): boolean {
  if (!node) return true;
  if (node.type === "binary_expr" && (node.operator === "AND" || node.operator === "OR")) {
    return isChartableLeaf(node.left) && isChartableLeaf(node.right);
  }
  if (node.type === "function") {
    const name = node.name?.name?.[0]?.value?.toLowerCase();
    const args = node.args?.value ?? [];
    if (name === "match_all") return args.length === 1 && isStringLiteral(args[0]);
    return (
      FIELD_FUNCTIONS.includes(name) &&
      args.length === 2 &&
      isColumnRef(args[0]) &&
      isStringLiteral(args[1])
    );
  }
  if (node.type !== "binary_expr" || !isColumnRef(node.left)) return false;
  const { operator, right } = node;
  if (COMPARISON_OPERATORS.includes(operator))
    return isValueLiteral(right) || right?.type === "bool";
  if (operator === "IS" || operator === "IS NOT") return right?.type === "null";
  if (operator === "IN" || operator === "NOT IN") {
    return (
      right?.type === "expr_list" && right.value?.length > 0 && right.value.every(isValueLiteral)
    );
  }
  if (operator === "LIKE") return isStringLiteral(right) && isChartableLike(right.value);
  if (operator === "NOT LIKE") {
    return isStringLiteral(right) && isChartableLike(right.value) && /^%.+%$/.test(right.value);
  }
  return false;
}

function countFilterConditions(filter: any): number {
  if (!filter) return 0;
  if (filter.filterType === "condition") return 1;
  return (filter.conditions ?? []).reduce(
    (total: number, child: any) => total + countFilterConditions(child),
    0,
  );
}

function convertWhereToFilter(where: any) {
  try {
    if (!where) {
      return {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [],
      };
    }
    const parsedCondition = parseCondition(where);

    // if parsed condition is an array, it means it's a group
    if (Array.isArray(parsedCondition)) {
      return {
        filterType: "group",
        logicalOperator: "AND",
        conditions: parsedCondition,
      };
    }
    // if parsed condition is an object, it means it's a condition
    return parsedCondition;
  } catch (error) {
    return {
      filterType: "group",
      logicalOperator: "AND",
      conditions: [],
    };
  }
}

function extractFilters(parsedAst: any) {
  try {
    return convertWhereToFilter(parsedAst.where);
  } catch (error) {
    return {
      filterType: "group",
      logicalOperator: "AND",
      conditions: [],
    };
  }
}

// Function to extract the table name
function extractTableName(parsedAst: any) {
  return parsedAst.from[0].table ?? null;
}

export const getFieldsFromQuery = async (query: any, timeField: string = "_timestamp") => {
  try {
    await importSqlParser();

    const ast: any = parser.astify(query);

    const streamName = extractTableName(ast) ?? null;
    // Pass parser to extractFields for CASE/WHEN reconstruction
    let fields = extractFields(ast, timeField, parser);
    let filters: any = extractFilters(ast);
    const joins = extractJoins(ast);
    const clauses = applyQueryClauses(ast, fields, timeField);

    // remove wrong fields and filters (but keep raw fields)
    fields = fields.filter((field: any) => field.column || field.type === "raw");

    // if type is condition
    if (filters?.filterType === "condition") {
      filters = {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [filters],
      };
    }

    return {
      fields,
      filters,
      streamName,
      joins,
      ...clauses,
    };
  } catch (error) {
    return {
      fields: [
        {
          column: timeField,
          alias: "x_axis_1",
          aggregationFunction: "histogram",
        },
        {
          column: timeField,
          alias: "y_axis_1",
          aggregationFunction: "count",
        },
      ],
      filters: {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [],
      },
      streamName: null,
      joins: [],
      limit: 0,
      orderedFields: [],
    };
  }
};

export const buildSqlQuery = (tableName: string, fields: any, whereClause: string) => {
  let query = "SELECT ";

  // If the fields array is empty, use *, otherwise join the fields with commas
  if (fields.length === 0) {
    query += "*";
  } else {
    query += fields.join(", ");
  }

  // Add the table name
  query += ` FROM "${tableName}"`;

  // If the whereClause is not empty, add it
  if (whereClause.trim() !== "") {
    query += " WHERE " + whereClause;
  }

  // Return the constructed query
  return query;
};
export const changeHistogramInterval = async (query: any, histogramInterval: any) => {
  try {
    // if histogramInterval is null or query is null or query is empty, return query
    if (query === null || query === "") {
      return query;
    }

    await importSqlParser();
    const ast: any = parser.astify(query);

    // Iterate over the columns to check if the column is histogram
    ast?.columns?.forEach((column: any) => {
      // check if the column is histogram
      if (
        column.expr.type === "function" &&
        column?.expr?.name?.name?.[0]?.value === "histogram" &&
        histogramInterval !== null
      ) {
        const histogramExpr = column.expr;
        if (histogramExpr.args && histogramExpr.args.type === "expr_list") {
          // if selected histogramInterval is null then remove interval argument
          if (!histogramInterval) {
            histogramExpr.args.value = histogramExpr.args.value.slice(0, 1);
          }
          // else update interval argument
          else {
            // check if there is existing interval value
            // if have then do not do anything
            // else insert new arg with given histogramInterval
            if (histogramExpr.args.value[1]) {
              // Update existing interval value
              // histogramExpr.args.value[1] = {
              //   type: "single_quote_string",
              //   value: `${histogramInterval}`,
              // };
            } else {
              // create new arg for interval
              histogramExpr.args.value.push({
                type: "single_quote_string",
                value: `${histogramInterval}`,
              });
            }
          }
        }
      }
    });

    const sql = parser.sqlify(ast);
    return sql.replace(/`/g, '"');
  } catch (error) {
    return query;
  }
};

export const convertQueryIntoSingleLine = async (query: any) => {
  try {
    // if query is null or empty, return query as is
    if (query === null || query === "") {
      return query;
    }

    await importSqlParser();
    const ast: any = parser.astify(query);

    const sql = parser.sqlify(ast);
    return sql.replace(/`/g, '"');
  } catch (error) {
    return query;
  }
};

export const getStreamNameFromQuery = async (query: any) => {
  let streamName: string | null = null;
  try {
    await importSqlParser();
    try {
      if (query && query != "" && maxParenDepth(query) <= SQL_PARSE_MAX_DEPTH) {
        const parsedQuery = parser?.astify(query);

        // Recursively find the first base table, descending into sub-queries in
        // FROM / WHERE / SELECT. This resolves `FROM (SELECT ... FROM stream)` to
        // `stream` instead of undefined. First table wins so a JOIN still reports
        // its main (first) table.
        const MAX_RECURSION_DEPTH = 50; // Prevent stack overflow
        const visitedNodes = new WeakSet(); // Prevent circular references

        const extractTablesFromNode = (node: any, depth: number = 0) => {
          if (!node || depth > MAX_RECURSION_DEPTH) {
            if (depth > MAX_RECURSION_DEPTH) {
              console.warn("Maximum recursion depth reached while parsing SQL query");
            }
            return;
          }

          if (typeof node === "object" && node !== null) {
            if (visitedNodes.has(node)) {
              return; // Skip already visited nodes
            }
            visitedNodes.add(node);
          }

          // Check if current node has a from clause
          if (node.from && Array.isArray(node.from)) {
            node.from.forEach((stream: any) => {
              if (stream.table && !streamName) {
                streamName = stream.table;
              }
              // Handle subquery in FROM clause
              if (stream.expr && stream.expr.ast) {
                extractTablesFromNode(stream.expr.ast, depth + 1);
              }
            });
          }

          // Check for nested subqueries in WHERE clause
          if (node.where && node.where.right && node.where.right.ast) {
            extractTablesFromNode(node.where.right.ast, depth + 1);
          }

          // Check for nested subqueries in SELECT expressions
          if (node.columns && Array.isArray(node.columns)) {
            node.columns.forEach((col: any) => {
              if (col.expr && col.expr.ast) {
                extractTablesFromNode(col.expr.ast, depth + 1);
              }
            });
          }
        };

        if (parsedQuery?.with) {
          let withObj = parsedQuery.with;
          // Ensure withObj is an array before iterating
          if (!Array.isArray(withObj)) {
            withObj = [withObj];
          }
          // Extract the base table from each CTE body.
          withObj.forEach((obj: any) => extractTablesFromNode(obj?.stmt));
        } else if (parsedQuery) {
          // Plain query — recurse so a sub-query in FROM resolves to its base table.
          extractTablesFromNode(parsedQuery);
        }
      }
    } catch (error) {
      console.log(error, "error parsing sql query");
    }
    return streamName;
  } catch (error) {
    return null;
  }
};

// List of known aggregation functions
const aggregationFunctions = new Set([
  "count",
  "count-distinct",
  "sum",
  "avg",
  "min",
  "max",
  "p50",
  "p90",
  "p95",
  "p99",
]);

// Helper function to process function arguments
const processFunctionArgs = (args: any[], isAggregation: boolean) => {
  if (isAggregation) {
    // Aggregation functions need a single `expr` argument
    return {
      distinct: null,
      expr: {
        type: "column_ref",
        table: null,
        column: args[0]?.value?.field || args[0]?.value || "unknown_column",
      },
      orderby: null,
      separator: null,
    };
  } else {
    // Regular functions need an `expr_list`
    return {
      type: "expr_list",
      value: args.map((arg) => ({
        type: "column_ref",
        table: null,
        column: arg.value?.field || arg.value || "unknown_column",
      })),
    };
  }
};

// Helper function to process fields for SELECT clause
const processField = (field: any) => {
  if (!field || !field.alias) return null; // Ignore invalid fields

  if (field.functionName) {
    const functionNameLower = field.functionName.toLowerCase();
    const isAggregation = aggregationFunctions.has(functionNameLower);

    return {
      type: "expr",
      expr: {
        type: isAggregation ? "aggr_func" : "function",
        name: isAggregation
          ? field.functionName.toUpperCase()
          : { name: [{ type: "default", value: field.functionName }] },
        args: processFunctionArgs(field.args || [], isAggregation),
        over: null,
      },
      as: field.alias,
    };
  } else {
    return {
      type: "expr",
      expr: {
        type: "column_ref",
        table: null,
        column: field.column || "unknown_column",
      },
      as: field.alias,
    };
  }
};

function buildJoinConditions(conditions: any[]): any {
  if (!conditions || conditions.length === 0) return null;

  if (conditions.length === 1) {
    return createBinaryExpr(conditions[0]);
  }

  let conditionTree: any = createBinaryExpr(conditions[0]);

  for (let i = 1; i < conditions.length; i++) {
    conditionTree = {
      type: "binary_expr",
      operator: "AND",
      left: conditionTree,
      right: createBinaryExpr(conditions[i]),
    };
  }

  return conditionTree;
}

function createBinaryExpr(condition: any) {
  return {
    type: "binary_expr",
    operator: condition.operation,
    left: {
      type: "column_ref",
      table: condition.leftField.streamAlias || null,
      column: { expr: { type: "default", value: condition.leftField.field } },
    },
    right: {
      type: "column_ref",
      table: condition.rightField.streamAlias || null,
      column: { expr: { type: "default", value: condition.rightField.field } },
    },
  };
}

// Main function to build SQL query using AST
export async function buildSQLQueryWithParser(fields: any, joins: any[]): Promise<string> {
  // Import parser
  await importSqlParser();

  const ast: any = {
    with: null,
    type: "select",
    options: null,
    distinct: { type: null },
    columns: [],
    from: [],
    where: null,
    groupby: { columns: [] },
    having: null,
    orderby: [],
    limit: { separator: "", value: [] },
    window: null,
  };

  const groupByFields: any[] = [];

  // Main table reference
  if (fields?.stream) {
    ast.from.push({
      db: null,
      table: fields.stream,
      as: null,
    });
  }

  // Process X-Axis Fields (Included in GROUP BY & ORDER BY if applicable)
  if (Array.isArray(fields?.x)) {
    fields.x.forEach((xField: any) => {
      const processedField = processField(xField);
      if (processedField) {
        ast.columns.push(processedField);
        groupByFields.push({
          type: "column_ref",
          table: null,
          column: xField.alias || xField.column || "unknown_column",
        });

        // Handle ORDER BY for X-axis
        if (xField.sortBy) {
          ast.orderby.push({
            expr: {
              type: "column_ref",
              table: null,
              column: xField.alias || xField.column || "unknown_column",
            },
            type: xField.sortBy.toLowerCase() === "desc" ? "DESC" : "ASC",
          });
        }
      }
    });
  }

  // Process Breakdown Fields (Included in GROUP BY & ORDER BY if applicable)
  if (Array.isArray(fields?.breakdown)) {
    fields.breakdown.forEach((breakdownField: any) => {
      const processedField = processField(breakdownField);
      if (processedField) {
        ast.columns.push(processedField);
        groupByFields.push({
          type: "column_ref",
          table: null,
          column: breakdownField.alias || breakdownField.column || "unknown_column",
        });

        // Handle ORDER BY for Breakdown
        if (breakdownField.sortBy) {
          ast.orderby.push({
            expr: {
              type: "column_ref",
              table: null,
              column: breakdownField.alias || breakdownField.column || "unknown_column",
            },
            type: breakdownField.sortBy.toLowerCase() === "desc" ? "DESC" : "ASC",
          });
        }
      }
    });
  }

  // Process Y-Axis Fields (These may have ORDER BY)
  if (Array.isArray(fields?.y)) {
    fields.y.forEach((yField: any) => {
      const processedField = processField(yField);
      if (processedField) {
        ast.columns.push(processedField);
        if (yField.sortBy) {
          ast.orderby.push({
            expr: {
              type: "column_ref",
              table: null,
              column: yField.alias || yField.column || "unknown_column",
            },
            type: yField.sortBy.toLowerCase() === "desc" ? "DESC" : "ASC",
          });
        }
      }
    });
  }

  // Assign GROUP BY fields if there are any
  if (groupByFields.length > 0) {
    ast.groupby = groupByFields;
  }

  // Process Joins
  if (Array.isArray(joins)) {
    joins.forEach((join: any) => {
      ast.from.push({
        db: null,
        table: join.stream,
        as: join.streamAlias,
        join: join.joinType.toUpperCase() + " JOIN",
        on: buildJoinConditions(join.conditions),
      });
    });
  }

  // Convert AST to SQL
  const sql = parser.sqlify(ast);
  return sql.replace(/`/g, '"'); // Replace backticks with double quotes for consistency
}

/**
 * Parse a raw WHERE clause text (from non-SQL mode) into the builder's filter
 * structure. Wraps the clause in a dummy SQL query to leverage the SQL parser.
 */
export const parseWhereClauseToFilter = async (
  whereClauseText: string,
): Promise<{
  filterType: string;
  logicalOperator: string;
  conditions: any[];
}> => {
  const defaultFilter = {
    filterType: "group" as const,
    logicalOperator: "AND",
    conditions: [] as any[],
  };

  if (!whereClauseText?.trim()) return defaultFilter;

  try {
    await importSqlParser();
    const ast: any = parser.astify(`SELECT * FROM "dummy" WHERE ${whereClauseText}`);
    if (!ast?.where) return defaultFilter;

    const filters = convertWhereToFilter(ast.where);

    // Ensure top-level is always a group
    if (filters?.filterType === "condition") {
      return {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [filters],
      };
    }

    // Non-condition results from convertWhereToFilter are always group-shaped
    return (filters || defaultFilter) as {
      filterType: string;
      logicalOperator: string;
      conditions: any[];
    };
  } catch {
    return defaultFilter;
  }
};

export const parseWhereClauseToFilterChecked = async (
  whereClauseText: string,
): Promise<{ filter: Awaited<ReturnType<typeof parseWhereClauseToFilter>>; complete: boolean }> => {
  if (!whereClauseText?.trim()) {
    return { filter: await parseWhereClauseToFilter(whereClauseText), complete: true };
  }
  await importSqlParser();
  const filter = await parseWhereClauseToFilter(whereClauseText);
  try {
    const ast: any = parser.astify(`SELECT * FROM "dummy" WHERE ${whereClauseText}`);
    return {
      filter,
      complete:
        isChartableLeaf(ast?.where) &&
        countWhereLeaves(ast?.where) === countFilterConditions(filter),
    };
  } catch {
    return { filter, complete: false };
  }
};

/**
 * Extract the WHERE clause text from a full SQL query.
 * Returns just the condition text without the WHERE keyword, or empty string
 * if the query has no WHERE clause.
 */
export const extractWhereClause = async (sql: string): Promise<string> => {
  if (!sql?.trim()) return "";

  try {
    await importSqlParser();
    const ast: any = parser.astify(sql);
    if (!ast?.where) return "";

    // Use exprToSQL if available (preferred: doesn't rely on AST schema for full SELECT)
    if (typeof parser.exprToSQL === "function") {
      const whereStr = parser.exprToSQL(ast.where);
      return whereStr ? whereStr.replace(/`/g, '"') : "";
    }

    // Fallback: build a minimal SELECT with the WHERE clause, then strip the prefix
    const dummyAst = {
      type: "select",
      columns: [{ expr: { type: "column_ref", table: null, column: "*" }, as: null }],
      from: [{ db: null, table: "dummy", as: null }],
      where: ast.where,
    };
    const dummySql = parser.sqlify(dummyAst);
    // dummySql = 'SELECT * FROM `dummy` WHERE <conditions>'
    const whereMatch = dummySql.match(/\bWHERE\b\s+([\s\S]+)$/i);
    return whereMatch ? whereMatch[1].replace(/`/g, '"') : "";
  } catch {
    return "";
  }
};

// Export internal functions for testing
export { formatValue, parseCondition, convertWhereToFilter, extractFilters, extractTableName };
