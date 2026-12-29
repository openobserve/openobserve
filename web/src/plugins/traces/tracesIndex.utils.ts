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
 * Pure helpers for the traces page (`Index.vue`), kept separate so the LLM
 * Insights time-range resolution can be unit-tested without mounting the SFC.
 */

import { analyzeTracesSql, isRowQuery, parseTracesSql } from "@/utils/traces/tracesSql";
import { unwrapStatement } from "@/utils/query/sqlBrackets";

const TIE_BREAK_COLUMNS = ["trace_id", "span_id"];

function orderKeyName(item: any): string {
  const expr = item?.expr;
  if (expr?.type !== "column_ref") return "";
  const column = expr.column;
  return String(typeof column === "string" ? column : (column?.expr?.value ?? ""));
}

/** Pages are separate queries, so a plain row query's ORDER BY gets trace_id, span_id to order equal values. */
export function withSqlTieBreaks(
  sql: string,
  parser: unknown,
  available: string[],
  timestampColumn: string,
): string {
  // A trailing comment or closing bracket would leave appended keys outside the ORDER BY.
  if (/--|\/\*/.test(sql) || unwrapStatement(sql) !== sql) return sql;
  if (!isRowQuery(analyzeTracesSql(sql, parser))) return sql;
  const orderBy = parseTracesSql(sql, parser).orderby;
  if (!Array.isArray(orderBy) || orderBy.length === 0) return sql;
  const keys = orderBy.map(orderKeyName);
  // The time sort stays single-key to keep the backend's time-ordered scan, as in filter mode.
  if (keys.length === 1 && keys[0] === timestampColumn) return sql;
  const missing = TIE_BREAK_COLUMNS.filter(
    (col) => !keys.includes(col) && (available.length === 0 || available.includes(col)),
  );
  if (missing.length === 0) return sql;
  const text = sql.trim().replace(/;\s*$/, "").trimEnd();
  return text + missing.map((col) => `, ${col} ASC`).join("");
}
