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

import {
  decodeColumns,
  encodeColumns,
  parseRowsParam,
  parseSharedPage,
} from "@/composables/useLogs/useLogsUrl";
import { isTracesScope, type TracesScope } from "@/utils/traces/tracesScope";
import {
  decodeGroupsSort,
  encodeGroupsSort,
  isDefaultGroupsSort,
  type GroupsSort,
} from "@/utils/traces/tracesGroups";

export const TRACES_DEFAULT_ROWS_PER_PAGE = 25;

export const TRACES_LIST_URL_KEYS = [
  "columns",
  "rows",
  "page",
  "show_histogram",
  "scope",
  "view",
  "group_by",
  "group_sort",
  "sort_by",
  "sort_order",
] as const;

export interface TracesListSort {
  by: string;
  order: "asc" | "desc";
}

export const DEFAULT_TRACES_SORT: Readonly<TracesListSort> = { by: "start_time", order: "desc" };

export interface TracesListState {
  columns: string[];
  defaultColumns: string[];
  rowsPerPage: number;
  /** 0-based, as `searchObj.data.resultGrid.currentPage` holds it. */
  currentPage: number;
  showHistogram: boolean;
  scope: TracesScope;
  /** The Spans view's Group by field; empty shows the span list. */
  groupBy: string;
  groupsSort: GroupsSort;
  sort: TracesListSort;
}

export interface DecodedTracesListState {
  columns: string[] | null;
  rowsPerPage: number | null;
  currentPage: number | null;
  showHistogram: boolean | null;
  scope: TracesScope | null;
  groupBy: string | null;
  groupsSort: GroupsSort | null;
  sort: TracesListSort | null;
}

const sameList = (a: string[], b: string[]) =>
  a.length === b.length && a.every((item, i) => item === b[i]);

/** The list-view URL keys for `state`; a key equal to its default is left out. */
export function encodeTracesListState(
  state: TracesListState,
): Record<string, string | number | boolean> {
  const query: Record<string, string | number | boolean> = {};
  const sorted =
    (state.sort.by !== DEFAULT_TRACES_SORT.by || state.sort.order !== DEFAULT_TRACES_SORT.order) &&
    showsColumn(state.sort.by, state.columns);
  // An empty list means the columns are not loaded yet, not that the user hid them all.
  if (state.columns.length && (sorted || !sameList(state.columns, state.defaultColumns))) {
    query.columns = encodeColumns(state.columns);
    // Columns go with a sort, so whoever opens the link sees the column it is sorted by.
    if (sorted) Object.assign(query, { sort_by: state.sort.by, sort_order: state.sort.order });
  }
  if (state.rowsPerPage !== TRACES_DEFAULT_ROWS_PER_PAGE) query.rows = state.rowsPerPage;
  if (state.currentPage > 0) query.page = state.currentPage + 1;
  if (!state.showHistogram) query.show_histogram = false;
  if (state.scope !== "all") query.scope = state.scope;
  if (state.groupBy) {
    query.view = "groups";
    query.group_by = state.groupBy;
    if (!isDefaultGroupsSort(state.groupsSort))
      query.group_sort = encodeGroupsSort(state.groupsSort);
  }
  return query;
}

// The time column is always shown.
export const showsColumn = (column: string, columns: string[] | null) =>
  column === DEFAULT_TRACES_SORT.by || !!columns?.includes(column);

function decodeSort(by: unknown, order: unknown, columns: string[] | null): TracesListSort | null {
  if (typeof by !== "string" || (order !== "asc" && order !== "desc")) return null;
  return showsColumn(by, columns) ? { by, order } : null;
}

/** Reads the list-view keys; null means the link does not carry that value. */
export function decodeTracesListState(query: Record<string, unknown>): DecodedTracesListState {
  const columns = decodeColumns(query.columns);
  const page = parseSharedPage(query.page);
  const histogram = query.show_histogram;
  const grouped = query.view === "groups" && typeof query.group_by === "string" && !!query.group_by;
  return {
    columns: columns?.length ? columns : null,
    rowsPerPage: parseRowsParam(query.rows),
    currentPage: page === null ? null : page - 1,
    showHistogram: histogram === "true" ? true : histogram === "false" ? false : null,
    scope: isTracesScope(query.scope) ? query.scope : null,
    groupBy: grouped ? (query.group_by as string) : null,
    groupsSort: grouped ? decodeGroupsSort(query.group_sort) : null,
    sort: decodeSort(query.sort_by, query.sort_order, columns),
  };
}
