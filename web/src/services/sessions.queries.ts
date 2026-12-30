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
import { MEDIUM_STALE_TIME } from "@/composables/query/cachePolicy";
import { sessionKeys, type TurnSpansRef } from "./sessions.querykeys";

/** `read` is the caller's streaming search; a partial answer must reject, so it is never cached. */
export const turnSpansQuery = (
  org: string,
  ref: TurnSpansRef,
  read: (signal: AbortSignal) => Promise<Record<string, unknown>[]>,
) =>
  queryOptions({
    queryKey: sessionKeys.turnSpans(org, ref),
    queryFn: ({ signal }) => read(signal),
    staleTime: MEDIUM_STALE_TIME,
    // A turn's prompts can be megabytes, so an unread entry leaves memory once it is stale.
    gcTime: MEDIUM_STALE_TIME,
    // The turn shows its own Retry.
    retry: false,
  });
