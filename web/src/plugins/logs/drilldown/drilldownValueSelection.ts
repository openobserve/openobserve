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

import { BREAKDOWN_EMPTY_LABEL, BREAKDOWN_EMPTY_VALUE } from "@/utils/logs/constants";
import { isNumericType, quoteIdent, quoteLiteral } from "./drilldownSql";
import type { DrillDownValueSelection as DrillDownValuePick } from "./drilldownFormat";

/** The stored part of a value pick, so the predicate is always rebuilt from field and value. */
export type DrillDownValueSelection = Pick<DrillDownValuePick, "field" | "value">;

/** A value selection with the predicate and chip label built from it. */
export type DrillDownValueCustomSelection = DrillDownValuePick;

const isBooleanType = (type: string | undefined): boolean =>
  typeof type === "string" && /^bool/i.test(type.trim());

const INTEGER_TEXT = /^[-+]?\d+$/;

const valueLiteral = (value: string, type: string | undefined): string => {
  const text = value.trim();
  // Past 2^53 a Number round-trip rounds the integer, so it goes in exactly as typed.
  if (isNumericType(type) && INTEGER_TEXT.test(text) && !Number.isSafeInteger(Number(text))) {
    return text;
  }
  if (isNumericType(type) && value.trim() !== "" && Number.isFinite(Number(value))) {
    return String(Number(value));
  }
  if (isBooleanType(type) && (value === "true" || value === "false")) return value;
  return quoteLiteral(value);
};

/** Rebuilds the predicate from field and value alone, so a link never carries SQL. */
export function buildValueSelection(
  selection: DrillDownValueSelection,
  fieldType?: string,
  formatLabel: (field: string, value: string) => string = (field, value) => `${field} = ${value}`,
): DrillDownValueCustomSelection {
  const column = quoteIdent(selection.field);
  const empty = selection.value === BREAKDOWN_EMPTY_VALUE;
  const typed = isNumericType(fieldType) || isBooleanType(fieldType);
  let sql = `${column} = ${valueLiteral(selection.value, fieldType)}`;
  // Comparing a typed column with '' fails to cast on the backend, so only text columns test for it.
  if (empty) sql = typed ? `${column} IS NULL` : `(${column} IS NULL OR ${column} = '')`;
  return {
    kind: "value",
    field: selection.field,
    value: selection.value,
    sql,
    label: formatLabel(selection.field, empty ? BREAKDOWN_EMPTY_LABEL : selection.value),
  };
}
