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

import { collapseBoxplotSummaryColumns } from "@/utils/dashboard/boxplotStats";

/**
 * Column names a custom SQL query returns, as a chip alias may name them.
 * Empty when the columns are unknown: the query was not parsed yet, or it
 * selects `*`, so any column may exist.
 */
export const getCustomQueryColumnNames = (
  customQueryFields: any[] | undefined,
  chartType?: string,
): string[] => {
  const names = (customQueryFields ?? [])
    .map((field: any) => field?.name)
    .filter((name: any): name is string => typeof name === "string" && name !== "");
  if (!names.length) return [];
  // A box plot's value chip keeps its base alias; the query returns `<alias>_min` … `<alias>_count`.
  return chartType === "boxplot" ? [...names, ...collapseBoxplotSummaryColumns(names)] : names;
};

/** Whether a mapped field names a column the custom query does not return. */
export const isCustomQueryColumnMissing = (field: any, columnNames: string[]): boolean => {
  // No known columns: nothing to compare with. VRL fields come from the function, not the SQL.
  if (!columnNames.length || !field?.alias || field?.isDerived) return false;
  return !columnNames.includes(field.alias);
};
