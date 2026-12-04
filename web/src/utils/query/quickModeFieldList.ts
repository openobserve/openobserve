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

/**
 * Enabling quick mode swaps the SELECT list of the query in the search bar for
 * the user's interesting fields. The projection is located by regex, so a query
 * containing a subquery cannot be rewritten safely: the pattern matches an inner
 * `SELECT ... FROM` just as readily as the outer one, and replacing it discards
 * the subquery's own projection along with any `DISTINCT` it carried. Such a
 * query is left untouched — `quick_mode` still goes out on the request, so field
 * trimming for `SELECT *` is unaffected.
 *
 * Both the subquery check and the rewrite run over a masked copy of the query in
 * which string literals and comments are blanked, so a `select ... from` inside a
 * quoted value is neither mistaken for a subquery nor rewritten, and a comment
 * cannot hide a subquery from the check.
 */

import { quoteSqlIdentifierIfNeeded } from "@/utils/query/sqlIdentifiers";

/** A `(` opening a nested SELECT — subquery, derived table, or CTE body. */
const SUBQUERY = /\(\s*SELECT\b/i;

/** The table right after a FROM: a quoted identifier (group 1, `""` escaped) or a bare name (group 2). */
const FROM_TABLE = /\s*(?:"((?:[^"]|"")*)"|([^\s,;()]+))/;

/** Every top-level SELECT: a multi-stream search has one per stream, and nesting was excluded by [[SUBQUERY]]. */
const SELECT_WORD = /\bSELECT\b/gi;

const FROM_WORD = /\bFROM\b/iy;

const SELECT_AT = /\bSELECT\b/iy;

const ENDS_WITH_DISTINCT = /\bDISTINCT\s+$/i;

/**
 * Blank out string literals, line comments and block comments, replacing each
 * character with a space and keeping newlines. The result is the same length as
 * the input, so offsets found in it address the original text directly.
 *
 * A single pass is needed rather than sequential regex replacements: a quote can
 * appear inside a comment (`-- don't`) and a `--` inside a quoted value, so
 * whichever construct opens first has to consume the other.
 */
const maskLiteralsAndComments = (sql: string): string => {
  const out = sql.split("");
  const blank = (from: number, to: number): void => {
    for (let k = from; k < to && k < out.length; k++) {
      if (out[k] !== "\n") out[k] = " ";
    }
  };

  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];

    // Quoted value or quoted identifier. '' inside a single-quoted value is an
    // escaped quote, not the end of it.
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === ch) {
          if (ch === "'" && sql[j + 1] === "'") {
            j += 2;
            continue;
          }
          break;
        }
        j++;
      }
      const end = Math.min(j + 1, sql.length);
      blank(i, end);
      i = end;
      continue;
    }

    if (ch === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i);
      const end = nl === -1 ? sql.length : nl;
      blank(i, end);
      i = end;
      continue;
    }

    if (ch === "/" && sql[i + 1] === "*") {
      const close = sql.indexOf("*/", i + 2);
      const end = close === -1 ? sql.length : close + 2;
      blank(i, end);
      i = end;
      continue;
    }

    i++;
  }

  return out.join("");
};

/** Whether the query nests a SELECT, ignoring quoted values and comments. */
export const hasSubquery = (query: string): boolean =>
  SUBQUERY.test(maskLiteralsAndComments(query));

// The FROM that closes a projection: not one in parentheses, as in extract(hour FROM ts), nor
// that of IS DISTINCT FROM. A projection meeting the next arm's SELECT first has no FROM.
const projectionEnd = (masked: string, at: number): number => {
  let depth = 0;
  for (let i = at; i < masked.length; i++) {
    if (masked[i] === "(") {
      depth++;
    } else if (masked[i] === ")") {
      depth--;
    } else if (depth === 0) {
      FROM_WORD.lastIndex = i;
      if (FROM_WORD.test(masked) && !ENDS_WITH_DISTINCT.test(masked.slice(at, i))) return i;
      SELECT_AT.lastIndex = i;
      if (SELECT_AT.test(masked)) return -1;
    }
  }
  return -1;
};

// Read from the original query: the mask blanks a quoted table name.
const tableAfter = (query: string, at: number): string => {
  const table = new RegExp(FROM_TABLE.source, "y");
  table.lastIndex = at;
  const found = table.exec(query);
  if (!found) return "";
  return found[1] !== undefined ? found[1].replace(/""/g, '"') : found[2];
};

/**
 * Replace each top-level projection with `fieldList`, or with `fieldList(table)` for the table its
 * FROM names, unless the query nests a SELECT — in which case the query is returned unchanged.
 */
export const replaceSelectFieldList = (
  query: string,
  fieldList: string | ((table: string) => string),
): string => {
  const masked = maskLiteralsAndComments(query);
  if (SUBQUERY.test(masked)) return query;

  // Matched against the mask but spliced into the original, so a projection is
  // replaced with the real text around it left byte-for-byte intact.
  let rewritten = "";
  let cursor = 0;
  for (const select of masked.matchAll(SELECT_WORD)) {
    const start = select.index ?? 0;
    if (start < cursor) continue;
    const from = projectionEnd(masked, start + select[0].length);
    if (from < 0) continue;
    const end = from + "FROM".length;
    const list = typeof fieldList === "string" ? fieldList : fieldList(tableAfter(query, end));
    rewritten += query.slice(cursor, start) + `SELECT ${list} FROM`;
    cursor = end;
  }

  return rewritten + query.slice(cursor);
};

/** The names of the field rows that list `stream` among their streams. */
export const fieldNamesOfStream = (
  rows: { name: string; streams?: string[] }[] | undefined,
  stream: string,
): Set<string> =>
  new Set((rows ?? []).filter((row) => row.streams?.includes(stream)).map((row) => row.name));

/** One stream's quick mode SELECT list in a UNION: only the interesting fields that stream has, else `*`. */
export const armSelectList = (interestingFields: string[], streamFields: Set<string>): string => {
  const own = interestingFields.filter((field) => streamFields.has(field));
  return own.length > 0 ? own.map((field) => quoteSqlIdentifierIfNeeded(field)).join(",") : "*";
};

export default replaceSelectFieldList;

/**
 * Quick mode selects only the interesting fields, so an expanded log row has
 * fewer fields than the stream. Returns the counts for a hint, or null when the
 * row was fetched with every field (quick mode off, SQL mode, several streams or
 * no interesting fields) or already shows them all.
 */
export const quickModeHiddenFieldCount = (
  row: Record<string, any> | null | undefined,
  state: {
    quickMode: boolean;
    sqlMode: boolean;
    streamCount: number;
    interestingFields: string[];
    streamFields: any[];
    allFieldsName?: string;
  },
): { shown: number; total: number } | null => {
  if (!row || !state.quickMode || state.sqlMode || state.streamCount !== 1) return null;
  if (!state.interestingFields?.length) return null;
  const names = new Set(
    (state.streamFields ?? [])
      .filter((field: any) => field?.isSchemaField && field.name !== state.allFieldsName)
      .map((field: any) => field.name),
  );
  if (!names.size) return null;
  const shown = [...names].filter((name) => Object.prototype.hasOwnProperty.call(row, name)).length;
  return shown < names.size ? { shown, total: names.size } : null;
};
