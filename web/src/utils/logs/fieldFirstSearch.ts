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

import { quoteSqlIdentifierIfNeeded } from "@/utils/query/sqlIdentifiers";
import { sqlLiteral } from "@/utils/query/sqlFilterBuilder";

// The logs page strips these from every schema, so they are never offered as fields.
const SYSTEM_COLUMNS = new Set(["_o2_id", "_original", "_all_values"]);

export interface FieldStream {
  stream: string;
  type: string;
}

export interface FieldStreams {
  name: string;
  streams: FieldStream[];
}

export type FieldOperator = "eq" | "neq" | "contains" | "exists" | "missing";

export const VALUELESS_OPERATORS: ReadonlySet<FieldOperator> = new Set(["exists", "missing"]);

export interface FieldCondition {
  field: string;
  op: FieldOperator;
  value: string;
  /** Every stream stores the field as a number, so a numeric value compares unquoted. */
  numeric?: boolean;
}

export interface FieldFirstSearch {
  streams: string[];
  conditions: FieldCondition[];
  /** Set when the user searched from the SQL view, so the page runs this exact query in SQL mode. */
  sql?: string;
}

interface ListedStream {
  name?: unknown;
  is_internal?: unknown;
  schema?: unknown;
}

/** Maps each field name to the user streams that hold it; internal streams are left out. */
export const buildFieldStreamIndex = (list: ListedStream[], timestampColumn: string) => {
  const byField = new Map<string, FieldStream[]>();
  for (const entry of list) {
    if (typeof entry?.name !== "string" || entry.is_internal === true) continue;
    if (!Array.isArray(entry.schema)) continue;
    for (const column of entry.schema) {
      const name = column?.name;
      if (typeof name !== "string" || !name || name === timestampColumn) continue;
      if (SYSTEM_COLUMNS.has(name)) continue;
      const streams = byField.get(name) ?? [];
      if (streams.some((s) => s.stream === entry.name)) continue;
      streams.push({ stream: entry.name, type: String(column.type ?? "") });
      byField.set(name, streams);
    }
  }
  return [...byField.entries()]
    .map(([name, streams]) => ({
      name,
      streams: streams.sort((a, b) => a.stream.localeCompare(b.stream)),
    }))
    .sort((a, b) => b.streams.length - a.streams.length || a.name.localeCompare(b.name));
};

/** Streams that hold every one of the fields; no fields means every stream in the index. */
export const streamsWithFields = (index: FieldStreams[], fields: string[]): string[] => {
  const streamsOf = (entry: FieldStreams | undefined) =>
    (entry?.streams ?? []).map((s) => s.stream);
  if (!fields.length) return [...new Set(index.flatMap((entry) => streamsOf(entry)))].sort();
  const byName = new Map(index.map((entry) => [entry.name, entry]));
  const [first, ...rest] = fields.map((field) => new Set(streamsOf(byName.get(field))));
  return [...first].filter((name) => rest.every((names) => names.has(name))).sort();
};

export const hasMixedTypes = (entry: FieldStreams | undefined) =>
  !!entry && new Set(entry.streams.map((s) => s.type)).size > 1;

const DECIMAL = /^-?\d+(\.\d+)?$/;

const NUMERIC_TYPE = /^(u?int\d*|float\d*|double|decimal.*|number)$/i;

export const isNumericField = (entry: FieldStreams | undefined) =>
  !!entry?.streams.length && entry.streams.every((s) => NUMERIC_TYPE.test(s.type));

/** A value operator left without a value reads as "has the field", which is how a user explores without knowing a value. */
export const buildFieldFilter = (condition: FieldCondition, sqlMode: boolean) => {
  const column = sqlMode ? quoteSqlIdentifierIfNeeded(condition.field) : condition.field;
  const value = condition.value.trim();
  if (condition.op === "missing") return `${column} IS NULL`;
  if (condition.op === "exists" || !value) return `${column} IS NOT NULL`;
  if (condition.op === "contains") {
    const target = condition.numeric ? `CAST(${column} AS VARCHAR)` : column;
    return `str_match(${target}, ${sqlLiteral(value)})`;
  }
  const literal = condition.numeric && DECIMAL.test(value) ? value : sqlLiteral(value);
  return `${column} ${condition.op === "neq" ? "!=" : "="} ${literal}`;
};

export const buildConditionsFilter = (conditions: FieldCondition[], sqlMode: boolean) =>
  conditions.map((c) => buildFieldFilter(c, sqlMode)).join(" AND ");

export const quoteStreamName = (stream: string) => `"${stream.replace(/"/g, '""')}"`;

/** The same shape the logs page runs for several streams: one SELECT per stream, unioned by column name. */
export const buildFieldSearchSql = (streams: string[], conditions: FieldCondition[]) => {
  const where = conditions.length
    ? "\nWHERE " + conditions.map((c) => buildFieldFilter(c, true)).join("\n  AND ")
    : "";
  return streams
    .map((stream) => `SELECT *\nFROM ${quoteStreamName(stream)}${where}`)
    .join("\nUNION ALL BY NAME\n");
};
