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

import { queryOptions } from "@tanstack/vue-query";
import statusPagesService from "./status_pages";
import type { StatusPageListItem } from "./status_pages";
import { statusPageKeys } from "./status_pages.querykeys";
import { LIVE_STALE_TIME } from "@/composables/query/cachePolicy";

// The editor writes without invalidating this key, so it takes the synthetics monitors' live tier.
export const statusPagesQuery = (org: string) =>
  queryOptions({
    queryKey: statusPageKeys.list(org),
    queryFn: async (): Promise<StatusPageListItem[]> =>
      ((await statusPagesService.list(org)).data as { pages?: StatusPageListItem[] })?.pages ?? [],
    staleTime: LIVE_STALE_TIME,
  });

/** One page with its components, which the list leaves out. */
export const statusPageDetailQuery = (org: string, id: string) =>
  queryOptions({
    queryKey: statusPageKeys.detail(org, id),
    queryFn: async () => (await statusPagesService.get(org, id)).data,
    staleTime: LIVE_STALE_TIME,
  });
