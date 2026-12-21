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

export type DestinationModule = "alert" | "pipeline";

/**
 * Keys only, dependency-free apart from `orgKey`, so a write in another domain
 * can drop this scope without importing this domain's transport — and so two
 * domains invalidating each other cannot form an import cycle.
 *
 * `all` is the invalidation scope; the rest are entries beneath it.
 */
export const destinationKeys = {
  // Prefix, not the exact module: an edit can move a destination between modules.
  all: (org: string) => orgKey(org, "alerts", "destinations"),
  // includeUsage rides the key: a picker fetch (false) and the dependency page's
  // fetch (true) return different shapes, so they must never share a cache entry.
  // excludeTypes rides the key only when set, so every unfiltered key stays as it was.
  list: (
    org: string,
    module?: DestinationModule,
    includeUsage?: boolean,
    excludeTypes?: readonly string[],
  ) =>
    orgKey(
      org,
      "alerts",
      "destinations",
      module ?? "all",
      includeUsage ? "with-usage" : "plain",
      ...(excludeTypes?.length ? [{ excludeTypes }] : []),
    ),
  revision: (org: string, name: string) => orgKey(org, "alerts", "destinations", "revision", name),
};
