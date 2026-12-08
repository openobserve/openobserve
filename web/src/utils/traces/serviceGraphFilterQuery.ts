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

import type { LocationQueryRaw } from "vue-router";
import type { ServiceHealthStatus } from "./serviceHealth";

const HEALTH_KEY = "sgHealth";
const ERRORS_ONLY_KEY = "sgErrorsOnly";
const SEARCH_KEY = "sgSearch";

export const SERVICE_GRAPH_FILTER_QUERY_KEYS = [HEALTH_KEY, ERRORS_ONLY_KEY, SEARCH_KEY] as const;

export const SERVICE_GRAPH_HEALTH_LEVELS: readonly ServiceHealthStatus[] = [
  "healthy",
  "degraded",
  "warning",
  "critical",
];

export interface ServiceGraphFilters {
  health: ServiceHealthStatus[];
  errorsOnly: boolean;
  search: string;
}

/** Known health levels, once each and in legend order; anything else is dropped. */
export const toHealthLevels = (values: unknown): ServiceHealthStatus[] =>
  Array.isArray(values)
    ? SERVICE_GRAPH_HEALTH_LEVELS.filter((level) => values.includes(level))
    : [];

export const readServiceGraphFilterQuery = (query: LocationQueryRaw): ServiceGraphFilters => ({
  health: toHealthLevels(firstText(query[HEALTH_KEY]).split(",")),
  errorsOnly: firstText(query[ERRORS_ONLY_KEY]) === "true",
  search: firstText(query[SEARCH_KEY]).trim(),
});

/** The query with the filter keys rewritten; inactive filters leave no key behind. */
export const writeServiceGraphFilterQuery = (
  query: LocationQueryRaw,
  filters: ServiceGraphFilters,
): LocationQueryRaw => {
  const next = { ...query };
  for (const key of SERVICE_GRAPH_FILTER_QUERY_KEYS) delete next[key];
  if (filters.health.length) next[HEALTH_KEY] = filters.health.join(",");
  if (filters.errorsOnly) next[ERRORS_ONLY_KEY] = "true";
  const search = filters.search.trim();
  if (search) next[SEARCH_KEY] = search;
  return next;
};

const firstText = (value: unknown): string => {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" ? first : "";
};
