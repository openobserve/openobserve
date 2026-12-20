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

// Literals, quoted identifiers and comments become same-length blanks, so offsets still point into the original SQL.
const maskNonCode = (sql: string): string =>
  sql.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\//g, (match) =>
    " ".repeat(match.length),
  );

// An OFFSET clause takes a count or a bind parameter; a column that happens to be named offset does not.
const OFFSET_CLAUSE = /offset\s+(\d+\b|\$\d+\b|\?|:[A-Za-z_]\w*)/iy;

/** The first match of `keyword` (a sticky regex) outside every parenthesis; one in a subquery, window, literal, quoted identifier or comment does not count. */
const topLevelMatch = (sql: string, keyword: RegExp): RegExpExecArray | null => {
  const code = maskNonCode(sql);
  let depth = 0;
  for (let i = 0; i < code.length; i++) {
    if (code[i] === "(") depth++;
    else if (code[i] === ")") depth--;
    else if (depth === 0 && !/[\w.]/.test(code[i - 1] ?? "")) {
      keyword.lastIndex = i;
      const match = keyword.exec(code);
      if (match) return match;
    }
  }
  return null;
};

/** Offset just past the first top-level ORDER BY, or -1. */
const topLevelOrderByEnd = (sql: string): number => {
  const match = topLevelMatch(sql, /order\s+by\b/iy);
  return match ? match.index + match[0].length : -1;
};

/** Whether the SQL sorts its own result with a top-level ORDER BY. */
export const hasTopLevelOrderBy = (sql: string): boolean => topLevelOrderByEnd(sql) >= 0;

/** Whether the SQL skips rows of its own result with a top-level OFFSET clause; OFFSET 0 skips none. */
export const hasTopLevelOffset = (sql: string): boolean => {
  const count = topLevelMatch(sql, OFFSET_CLAUSE)?.[1];
  return count !== undefined && !/^0+$/.test(count);
};

const ORDER_KEY =
  /^\s*(?:"((?:[^"]|"")+)"|([A-Za-z_][\w$]*))\s*(asc\b|desc\b)?\s*(?:,|nulls\b|limit\b|offset\b|;|--|\/\*|$)/i;

/** The first key of the top-level ORDER BY and its direction, when the key is a plain or double-quoted column name. */
export const firstTopLevelOrderBy = (sql: string): { key: string; descending: boolean } | null => {
  const end = topLevelOrderByEnd(sql);
  if (end < 0) return null;
  const match = ORDER_KEY.exec(sql.slice(end));
  if (!match) return null;
  const key = match[1] !== undefined ? match[1].replace(/""/g, '"') : match[2];
  return { key, descending: match[3]?.toLowerCase() === "desc" };
};

/** The first key of the top-level ORDER BY when it is a plain or double-quoted column name, else null. */
export const firstTopLevelOrderByKey = (sql: string): string | null =>
  firstTopLevelOrderBy(sql)?.key ?? null;
