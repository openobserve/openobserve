import { relaxConditions, removeConditions } from "@/utils/query/sqlFilterBuilder";

/**
 * Shared filter utilities for the Traces feature.
 * Canonical source — imported by SearchBar.vue and useTraces.ts.
 */

// A SQL string literal; a quote inside it is doubled ('O''Brien').
const SQL_STRING = `'(?:[^']|'')*'`;
// O2 field names may start with a digit (format_key keeps digits anywhere).
const SIMPLE_CONDITION = new RegExp(
  `^(?:"[^"]+"\\.|\\w+\\.)?"?(\\w+)"?(?:\\s*(=|!=|<>)\\s*(${SQL_STRING}|-?\\d+(?:\\.\\d+)?|true|false)|\\s+(is(?:\\s+not)?)\\s+null)$`,
  "i",
);

// A parenthesised run of one field's conditions, which may hold one such run itself: `((f='a' OR f='b') AND f!='c')`.
export const fieldGroupPattern = (condPat: string): string => {
  const run = (term: string) => `\\(\\s*${term}(?:\\s+(?:OR|AND)\\s+${term})*\\s*\\)`;
  return run(`(?:${run(condPat)}|${condPat})`);
};

/** Regex source for one condition on `fieldName`, written bare, double-quoted or stream-qualified. */
export const fieldConditionPattern = (fieldName: string, opPat: string): string => {
  const esc = fieldName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const valPat = `(?:${SQL_STRING}|null|-?\\d+(?:\\.\\d+)?|true|false)`;
  // The lookbehind stops `operation_name` matching inside `db_operation_name` or `k8s-pod` inside `my-k8s-pod`,
  // and `level` after a qualifier such as `t.`, which the optional quoted prefix does not cover.
  return `(?<![\\w.\\-"])(?:"[^"]+"\\.)?(?:"${esc}"|${esc})\\s*${opPat}\\s*${valPat}`;
};

// A double-quoted name of any characters, or a bare one such as `level`, `a.b` or `k8s-pod`.
const CONDITION_NAME = `(?:"((?:[^"]|"")+)"|([^\\s"'()=!<>]+)(?![^\\s"'()=!<>]))`;

/**
 * Extracts the field name from a filter expression such as
 * `field='val'`, `field!='val'`, `(field='x' OR field='y')`, etc.
 */
export const getFieldFromExpression = (expression: string): string | null =>
  fieldOfCondition(expression, "(?:=|!=|is)", "(?:=|!=|>=|<=|>|<|is)");

/** The field a condition starts with, quoted, bare or stream-qualified (`"s".f`, `"s"."k8s-pod"`), after any leading brackets. */
export const fieldOfCondition = (
  expression: string,
  qualifiedOperators: string,
  operators: string,
): string | null => {
  const cleaned = expression.trim().replace(/^(?:\(\s*)+/, "");
  const match =
    cleaned.match(new RegExp(`^"[^"]+"\\.${CONDITION_NAME}\\s*${qualifiedOperators}`, "i")) ||
    cleaned.match(new RegExp(`^${CONDITION_NAME}\\s*${operators}`, "i"));
  if (!match) return null;
  return match[1] !== undefined ? match[1].replace(/""/g, '"') : match[2];
};

/**
 * Tries to replace an existing condition for `fieldName` in `queryStr` with
 * `newExpression`. Returns the modified string, or the original if not found.
 * Handles both parenthesized multi-value groups and single conditions.
 */
export const replaceExistingFieldCondition = (
  queryStr: string,
  fieldName: string,
  newExpression: string,
): string | null => {
  const condPat = fieldConditionPattern(fieldName, `(?:=|!=|>=|<=|>|<|is(?:\\s+not)?)`);

  // Try parenthesized multi-value group first: (field = 'x' OR/AND field = 'y')
  const multiRegex = new RegExp(fieldGroupPattern(condPat), "gi");
  if (multiRegex.test(queryStr)) {
    return queryStr.replace(multiRegex, () => newExpression);
  }

  // Try range condition: field >= val AND field <= val (e.g. duration filters)
  const rangeRegex = new RegExp(`${condPat}\\s+(?:and|AND)\\s+${condPat}`, "gi");
  if (rangeRegex.test(queryStr)) {
    return queryStr.replace(rangeRegex, () => newExpression);
  }

  // Try single condition
  const singleRegex = new RegExp(condPat, "gi");
  if (singleRegex.test(queryStr)) {
    return queryStr.replace(singleRegex, () => newExpression);
  }

  return null;
};

const isFieldGroup = (where: string, fieldName: string): boolean => {
  const condPat = fieldConditionPattern(fieldName, `(?:=|!=|>=|<=|>|<|is(?:\\s+not)?)`);
  return new RegExp(`^${fieldGroupPattern(condPat)}$`, "i").test(`(${where})`);
};

/**
 * Removes all conditions for `fieldName` from `queryStr`.
 * The whole string is treated as the WHERE clause. Cleans up dangling AND
 * connectors after removal.
 */
export const removeFieldCondition = (queryStr: string, fieldName: string): string => {
  const esc = fieldName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Operators: comparison (= != > < >= <=) or `IS` (covers IS NULL / IS NOT
  // NULL produced for null-value filters). Without `is`, null conditions were
  // never matched and stayed in the query after the value was unchecked.
  const op = `(?:[=!<>]|is\\b)`;
  const fieldPattern = new RegExp(`^"?${esc}"?\\s*${op}`, "i");

  // The whole string is the where clause. Do not split on "|": the legacy
  // "function | where" syntax is gone, and the split is quote-unaware, so a pipe
  // inside a term such as match_all('text | error') would hide the conditions
  // before the pipe from removal and corrupt the term on rejoin.
  return removeConditions(queryStr.trim(), (condition) => fieldPattern.test(condition));
};

/** `queryStr` with every condition on `fieldName` gone and any OR group holding one dropped whole, so the rest never narrows the rows. */
export const relaxFieldCondition = (queryStr: string, fieldName: string): string => {
  const esc = fieldName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const fieldPattern = new RegExp(`^"?${esc}"?\\s*(?:[=!<>]|is\\b)`, "i");
  return relaxConditions(queryStr.trim(), (condition) => fieldPattern.test(condition));
};

/**
 * Applies a single filter term to a base editor value using replace-or-append logic.
 * Returns the new editor value.
 */
export const applyFilterTerm = (
  filter: string,
  baseText: string,
  mode: "replace" | "append" = "replace",
): string => {
  const baseValue = dropTrailingSemicolons(baseText);
  const fieldName = mode === "append" ? null : getFieldFromExpression(filter);
  // ANDing onto a bare top-level OR would bind only to its last branch.
  const base = baseValue.trim();
  if (base && splitTopLevel(base, "or").length > 1) {
    // An OR of only this field's conditions is its whole condition, as it is once bracketed.
    if (fieldName && isFieldGroup(base, fieldName)) return filter;
    return `${wrapInParens(base)} and ${filter}`;
  }

  // The whole base value is the where clause — never split it on "|". The split
  // is quote-unaware, so a pipe inside a term such as match_all('text | error')
  // would be rejoined as "| " and silently alter the search term.
  const replaced = fieldName ? replaceExistingFieldCondition(baseValue, fieldName, filter) : null;

  if (replaced !== null) return replaced;

  return baseValue !== "" ? baseValue + " and " + filter : filter;
};

/** Merges a span filter term into the explorer query: `=` replaces the field's top-level `=` conditions, any other term is appended unless already there. */
export const mergeFilterTerm = (term: string, baseQuery: string): string => {
  if (isCommentOnly(term)) return baseQuery;
  const base = dropTrailingSemicolons(baseQuery).trim();
  if (!base) return term;
  // A comment-only query has no condition for `and` to join.
  if (isCommentOnly(base)) return `${base}\n${term}`;
  // ANDing onto a bare top-level OR would bind only to its last branch.
  if (splitTopLevel(base, "or").length > 1) return `${wrapInParens(base)} and ${term}`;
  const appended = joinWithAnd([base, term]);

  const conjuncts = splitTopLevel(base, "and");
  const incoming = parseSimpleCondition(term);
  if (incoming?.operator === "=") {
    const isSameFieldEquality = (c: string) => {
      const cond = parseSimpleCondition(c);
      return cond?.field === incoming.field && cond.operator === "=";
    };
    const first = conjuncts.findIndex(isSameFieldEquality);
    if (first === -1) return appended;
    return joinWithAnd(
      conjuncts
        .map((c, i) => (i === first ? term : c))
        .filter((c, i) => i === first || !isSameFieldEquality(c)),
    );
  }

  const key = conditionKey(term);
  return conjuncts.some((c) => conditionKey(c) === key) ? base : appended;
};

/** Merges each top-level `and` condition of `pending` into `baseQuery` with mergeFilterTerm's rules. */
export const mergePendingFilters = (pending: string, baseQuery: string): string => {
  const conditions = pending.trim();
  if (!conditions) return baseQuery;
  // Splitting a pending top-level or on `and` would AND its branches apart.
  const terms =
    splitTopLevel(conditions, "or").length > 1
      ? [wrapInParens(conditions)]
      : splitTopLevel(conditions, "and");
  return terms.reduce((query, term) => mergeFilterTerm(term, query), baseQuery);
};

const isEqualityOn = (term: string, field: string, value: string): boolean => {
  const condition = parseSimpleCondition(term);
  return (
    condition?.field === field.toLowerCase() &&
    condition.operator === "=" &&
    condition.value === value
  );
};

/** True when every row the filter returns meets `field = value`: the condition is ANDed at the top, not under an OR. */
export const isRequiredCondition = (query: string, field: string, value: string): boolean => {
  const where = query.trim();
  if (splitTopLevel(where, "or").length > 1) return false;
  return splitTopLevel(where, "and").some((term) => {
    const group = /^\(([\s\S]*)\)$/.exec(term);
    if (group) return isRequiredCondition(group[1], field, value);
    return isEqualityOn(term, field, value);
  });
};

/** Cuts out the `field = value` conditions isRequiredCondition finds, keeping any under an OR and the rest of the text as written. */
export const removeRequiredCondition = (query: string, field: string, value: string): string => {
  if (splitTopLevel(query, "or").length > 1) return query;
  let result = query;
  let from = 0;
  const terms = splitTopLevel(query, "and").map((text) => {
    const start = query.indexOf(text, from);
    from = start + text.length;
    return { text, start };
  });
  // Last to first, so each cut leaves the earlier offsets valid.
  for (const { text, start } of terms.reverse()) {
    const group = /^\(([\s\S]*)\)$/.exec(text);
    const inner = group ? removeRequiredCondition(group[1], field, value) : null;
    let replacement: string | null = null;
    if (group && inner !== group[1]) replacement = inner!.trim() ? `(${inner})` : "";
    else if (!group && isEqualityOn(text, field, value)) replacement = "";
    if (replacement === null) continue;
    result = result.slice(0, start) + replacement + result.slice(start + text.length);
  }
  if (result === query) return query;
  const tidy = dropDanglingConnectors(result);
  // Errors-only bracketed an OR filter to AND onto it; once that is gone, so are the brackets.
  const lone = /^\(([\s\S]*)\)$/.exec(tidy);
  return lone && splitTopLevel(tidy, "and").length === 1 && splitTopLevel(lone[1], "or").length > 1
    ? lone[1]
    : tidy;
};

// String literals, quoted names and comments, which may hold a lone `and`, `or` or bracket.
const OPAQUE_SQL = /'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\//g;

/** Removes the `and`/`or` connectors and empty brackets that cutting a condition out of a filter leaves behind. */
export const dropDanglingConnectors = (query: string): string => {
  const opaque: string[] = [];
  let text = query.replace(OPAQUE_SQL, (part) => `\uE000${opaque.push(part) - 1}\uE000`);
  let before: string;
  do {
    before = text;
    text = text
      // A name before the brackets, even across a space, makes them a call: `now ()`.
      .replace(/(^|[^\w\s\uE000]|\b(?:and|or))(\s*)\(\s*\)/gi, "$1$2")
      .replace(/\(\s*(?:and|or)\b\s*/gi, "(")
      .replace(/\s*\b(?:and|or)\s*\)/gi, ")")
      // The cut condition was ANDed to one side, so where an AND meets an OR the OR is the one that stays.
      .replace(/\b(and|or)\s+(and|or)\b/gi, (_m, a: string, b: string) => (/^or$/i.test(b) ? b : a))
      .replace(/^\s*(?:and|or)\b\s*/i, "")
      .replace(/\s*\b(?:and|or)\s*$/i, "");
  } while (text !== before);
  return text.trim().replace(/\uE000(\d+)\uE000/g, (_m, index: string) => opaque[Number(index)]);
};

/** Builds a SQL filter term; only a real null becomes `is null`, the text "null" stays a quoted value, and `keepMissing` lets `!=` keep spans without the field. */
export const buildFilterTerm = (
  field: string,
  value: string | null,
  operator: "=" | "!=" = "=",
  keepMissing = false,
): string => {
  if (value === null) {
    return operator === "=" ? `${field} is null` : `${field} is not null`;
  }
  const escaped = String(value).replace(/'/g, "''");
  const term = `${field} ${operator} '${escaped}'`;
  return operator === "=" || !keepMissing ? term : `(${term} or ${field} is null)`;
};

/** Splits `query` on a top-level `and`/`or`, skipping quoted text, comments and parenthesised groups. */
const splitTopLevel = (query: string, keyword: "and" | "or"): string[] => {
  // SQL lets the keyword touch a parenthesis: `a = '1' or(b = '2')`, `(a = '1')or b`.
  const separator = new RegExp(`^\\s*${keyword}(?:\\s+|(?=\\())`, "i");
  // Offsets match `query`, so the scan reads the masked text and the parts are cut from the original.
  const { masked } = maskSqlComments(query);
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i];
    if (quote) {
      if (ch === quote && masked[i + 1] === quote) i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    if (depth !== 0 || (ch !== ")" && !/\s/.test(ch))) continue;
    const end = ch === ")" ? i + 1 : i;
    const match = separator.exec(masked.slice(end));
    if (match) {
      parts.push(query.slice(start, end).trim());
      i = end + match[0].length - 1;
      start = i + 1;
    }
  }
  parts.push(query.slice(start).trim());
  return parts.filter((p) => p !== "");
};

/** Replaces `--` and block comments outside string literals with spaces of the same length; `openLineComment` is true when the text ends inside a `--` comment. */
const maskSqlComments = (query: string): { masked: string; openLineComment: boolean } => {
  let masked = "";
  let quote: string | null = null;
  let i = 0;
  while (i < query.length) {
    const ch = query[i];
    const pair = query.slice(i, i + 2);
    if (!quote && (pair === "--" || pair === "/*")) {
      const close = pair === "--" ? query.indexOf("\n", i) : query.indexOf("*/", i + 2);
      if (close === -1) {
        masked += " ".repeat(query.length - i);
        return { masked, openLineComment: pair === "--" };
      }
      const end = pair === "--" ? close : close + 2;
      masked += " ".repeat(end - i);
      i = end;
      continue;
    }
    if (quote && ch === quote) quote = null;
    else if (!quote && (ch === "'" || ch === '"')) quote = ch;
    masked += ch;
    i++;
  }
  return { masked, openLineComment: false };
};

/** True when `sql` ends inside a `--` comment, which would swallow anything added after it on the same line. */
const endsInLineComment = (sql: string): boolean => maskSqlComments(sql).openLineComment;

const isCommentOnly = (sql: string): boolean => maskSqlComments(sql).masked.trim() === "";

/** `sql` without the `;` that ends it, keeping any comment after it; text that has none comes back as typed. */
const dropTrailingSemicolons = (sql: string): string => {
  const { masked } = maskSqlComments(sql);
  const end = masked.replace(/[;\s]+$/, "").length;
  if (!masked.includes(";", end)) return sql;
  // split(""), not spread: `masked` is indexed by UTF-16 unit, and an emoji is two of them.
  const kept = sql
    .slice(end)
    .split("")
    .filter((_ch, i) => masked[end + i] !== ";")
    .join("");
  return (sql.slice(0, end) + kept).trimEnd();
};

const joinWithAnd = (conditions: string[]): string =>
  conditions.reduce((sql, next) => `${sql}${endsInLineComment(sql) ? "\n" : " "}and ${next}`);

const wrapInParens = (sql: string): string => `(${sql}${endsInLineComment(sql) ? "\n" : ""})`;

/** `is null` parses as an `=` on null, since buildFilterTerm emits it for an `=` on a null value. */
const parseSimpleCondition = (
  condition: string,
): { field: string; operator: "=" | "!="; value: string } | null => {
  const match = SIMPLE_CONDITION.exec(maskSqlComments(condition).masked.trim());
  if (!match) return null;
  const [, field, operator, value, isOperator] = match;
  const negated = isOperator ? /not/i.test(isOperator) : operator !== "=";
  // Unquoted SQL identifiers are case-insensitive, and O2 stores field names lowercase.
  return { field: field.toLowerCase(), operator: negated ? "!=" : "=", value: value ?? "null" };
};

const conditionKey = (condition: string): string => {
  const cond = parseSimpleCondition(condition);
  if (cond) return `${cond.field} ${cond.operator} ${cond.value}`;
  // An exclusion that keeps spans without the field is compared by its value, whose case and spaces count.
  const [, exclusion] = /^\(([\s\S]+) or \S+ is null\)$/i.exec(condition.trim()) ?? [];
  if (exclusion && parseSimpleCondition(exclusion)) return `${conditionKey(exclusion)} or null`;
  return condition.trim().replace(/\s+/g, " ").toLowerCase();
};
