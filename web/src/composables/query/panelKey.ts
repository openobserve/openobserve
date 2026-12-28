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
  isQueryVariableAllPending,
  resolveQueryVariableValue,
} from "@/utils/dashboard/variables/queryVariableUtils";

// An "All" still waiting for its options cannot name the rows it stands for, so it matches no saved result.
const PENDING_ALL_CACHE_VALUE = "_o2_all_pending_";

/**
 * Schema paths that do not affect the query result. Bumping a version or
 * dragging a panel must not invalidate its data.
 */
export const PANEL_KEY_IGNORED_PATHS = [
  "panelSchema.version",
  "panelSchema.layout",
  "panelSchema.htmlContent",
  "panelSchema.markdownContent",
  "panelSchema.customChartResult",
];

/**
 * Keep only the variable fields the query actually depends on. `options`,
 * `isLoading` and friends are runtime state and change constantly.
 */
export const normalizeVariablesForCache = (variables: any[]): any[] => {
  if (!variables || !Array.isArray(variables)) return variables;
  return variables.map((v) => ({
    name: v.name,
    type: v.type,
    value: isQueryVariableAllPending(v) ? PENDING_ALL_CACHE_VALUE : resolveQueryVariableValue(v),
    scope: v.scope,
    multiSelect: v.multiSelect,
    query_data: v.query_data,
  }));
};
