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
import { orgKey } from "@/composables/query/keys";
import { LIVE_STALE_TIME } from "@/composables/query/cachePolicy";
import securityIntelMatch, { type IntelMatchResponse } from "./securityIntelMatch";

export const securityIntelMatchKeys = {
  lookup: (org: string, values: string[]) =>
    orgKey(org, "security", "intel", "match", values.join("\n")),
};

/** Feeds sync hourly and lists change by hand, so a lookup reads on the live tier. */
export const intelMatchQuery = (org: string, values: string[]) =>
  queryOptions({
    queryKey: securityIntelMatchKeys.lookup(org, values),
    queryFn: async (): Promise<IntelMatchResponse> =>
      (await securityIntelMatch.lookup(org, values)).data,
    staleTime: LIVE_STALE_TIME,
  });
