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

import { orgKey } from "@/composables/query/keys";
import { stableFilters } from "@/composables/query/queryClient";

/**
 * Keys only, dependency-free apart from the key helpers, so a write in another domain
 * can drop this scope without importing this domain's transport — and so two
 * domains invalidating each other cannot form an import cycle.
 *
 * `all` is the invalidation scope; the rest are entries beneath it.
 */
export const incidentKeys = {
  all: (org: string) => orgKey(org, "incidents"),
  list: (org: string, status: string, limit: number, offset: number) =>
    orgKey(org, "incidents", "list", { status, limit, offset }),
  /** A page under any filter; the whole filter set is in the key. */
  page: (org: string, filters: object = {}) =>
    orgKey(org, "incidents", "page", stableFilters({ ...filters })),
  stats: (org: string) => orgKey(org, "incidents", "stats"),
  labels: (org: string, status: string[] = []) =>
    orgKey(org, "incidents", "labels", [...status].sort().join(",") || "all"),
  recurring: (org: string, filters: object = {}) =>
    orgKey(org, "incidents", "recurring", stableFilters({ ...filters })),
  insights: (org: string, days: number) => orgKey(org, "incidents", "insights", days),
  detail: (org: string, id: string) => orgKey(org, "incidents", "detail", id),
  events: (org: string, id: string) => orgKey(org, "incidents", "events", id),
};
